import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const authority = readFileSync(join(__dirname, 'sharedWorkAuthority.ts'), 'utf8')

describe('P19 CoreEngine shared-work authority source boundary', () => {
  it('has no direct database, loop, Heartbeat, runtime-event, route, server, or tool owner', () => {
    expect(authority).not.toMatch(
      /from ['"][^'"]*(?:config\/database|kysely|\/loop|heartbeat|runtimeEvents|tools\/(?:registry|schema|metadata)|server|routes)[^'"]*['"]/i
    )
    expect(authority).not.toMatch(
      /insertInto|updateTable|deleteFrom|emitRuntimeEvent|enqueue|scheduleWakeup|registerTool/
    )
  })

  it('requires row lock plus combined runtime-fenced OCC/action/session/event commits', () => {
    for (const contract of [
      'lockOriginForMutation',
      'lockTaskForAssignment',
      'commitClaimWithRuntimeFenceAndOcc',
      'commitReleaseWithRuntimeFenceAndOcc',
      'lease_expires_at > statement_timestamp()',
      'actionLogId',
      'loadCanonicalTaskSession',
    ]) {
      expect(authority).toContain(contract)
    }
    expect(authority.indexOf('trx.lockOriginForMutation(command)')).toBeLessThan(
      authority.indexOf('trx.tasks.lockTaskForAssignment({')
    )
    expect(authority.indexOf('trx.tasks.lockTaskForAssignment({')).toBeLessThan(
      authority.indexOf('trx.commitClaimWithRuntimeFenceAndOcc({')
    )
  })

  it('composes productive discovery and mutation through the persistence port', () => {
    // E10/ACT-11 `team_work_discover`: `discoveryReady` is now real, backed by a genuine
    // bounded read adapter and SERIALIZABLE mutation adapter (`sharedWorkDiscoveryPersistencePort.ts`)
    // — same composition pattern as `mailboxAuthority.ts` / `mailboxPersistencePorts.ts`. This file
    // itself must not construct the singleton (that would create a circular dependency).
    expect(authority).not.toMatch(/export const coreEngineSharedWorkAuthority\s*=\s*new/)
    expect(authority).toContain('sharedWorkDiscoveryPersistencePort')

    const port = readFileSync(join(__dirname, 'sharedWorkDiscoveryPersistencePort.ts'), 'utf8')
    expect(port).toContain('discoveryReady: true')
    for (const gate of [
      'mutationReady: true',
      'claimEventProducerReady: true',
      'releaseEventProducerReady: true',
    ]) {
      expect(port).toContain(gate)
    }
    expect(port).toContain(".setIsolationLevel('serializable')")
    expect(port).toContain('insertSharedWorkActionAndWake(trx, action, intent.command)')
    expect(port).toContain(
      'export const coreEngineSharedWorkAuthority = composeSharedWorkAuthority()'
    )
  })

  it('uses locale-independent ordering and rejects malformed/over-bound adapter snapshots', () => {
    expect(authority).toContain('compareSharedWorkCodeUnits')
    expect(authority).not.toContain('localeCompare')
    expect(authority).toContain('snapshot.tasks.length > command.limit')
    expect(authority).toContain('new Set(taskRefs).size !== taskRefs.length')
    expect(authority).toContain("code: 'DISCOVERY_SNAPSHOT_INVALID'")
    expect(authority).toContain('routing keys must be trim-canonical')
  })

  it('preserves exact authoritative identity/ref bytes instead of trim-normalizing them', () => {
    expect(authority).toContain('value must be trim-canonical')
    expect(authority).toContain('object ref must be trim-canonical')
    expect(authority).not.toMatch(/\.trim\(\)\.min\(/)
  })

  it('parses full journal actions and exact replay identity before returning duplicate', () => {
    expect(authority).toContain('claimActionSchema.safeParse')
    expect(authority).toContain('releaseActionSchema.safeParse')
    for (const exactField of [
      'team_config_version',
      'preservedPartialRefs',
      'reasonRef',
      'canonicalSession.sessionId',
      'pendingEvent.dedupeKey',
      'policyEvidence.policy_key',
    ]) {
      expect(authority).toContain(exactField)
    }
    expect(authority).not.toMatch(/existing\.action\s+as\s+Extract/)
  })

  it('allows recovery to release or escalate only and never selects a successor', () => {
    expect(authority).toContain('planSharedWorkRecovery(input)')
    expect(authority).not.toMatch(
      /newEmployeeId|successorEmployeeId|reassignTo|selectSuccessor|system_recovery/
    )
  })
})
