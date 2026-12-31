import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { isEmittableRuntimeEventType, isReservedRuntimeEventType } from '../runtime/runtimeEvents'
import {
  SUBPROCESS_PARENT_CANCELLATION_SEMANTICS,
  decideSubprocessCancelVsComplete,
  validateSubprocessCancellationPrecondition,
  type SubprocessCancellationPrecondition,
} from './cancellation'
import { ids, subprocessEnvelope } from './testFixtures'

const coreRoot = join(__dirname, '../../../')
const authoritySource = readFileSync(join(coreRoot, 'coreengine/subprocessAuthority.ts'), 'utf8')
const cancellationSource = readFileSync(join(__dirname, 'cancellation.ts'), 'utf8')
const resultPersistenceSource = readFileSync(join(__dirname, 'resultPersistence.ts'), 'utf8')

const precondition = (
  overrides: Partial<SubprocessCancellationPrecondition> = {}
): SubprocessCancellationPrecondition => ({
  tenantId: ids.tenant,
  ownerEmployeeId: ids.owner,
  subprocessId: ids.subprocess,
  expectedVersion: 3,
  reasonCode: 'owner_cancelled',
  idempotencyKey: 'cancel:subprocess:3',
  correlationId: 'parent-run:tool-call-3',
  ...overrides,
})

describe('P12 subprocess cancellation foundation', () => {
  it('binds cancellation preconditions to exact tenant, owner, and subprocess lineage', () => {
    expect(() =>
      validateSubprocessCancellationPrecondition({
        dispatch: subprocessEnvelope(),
        precondition: precondition(),
      })
    ).not.toThrow()
    expect(() =>
      validateSubprocessCancellationPrecondition({
        dispatch: subprocessEnvelope(),
        precondition: precondition({ tenantId: '20000000-0000-4000-8000-000000000001' }),
      })
    ).toThrow('SUBPROCESS_PRINCIPAL_MISMATCH')
  })

  it.each([
    ['reason code', { reasonCode: ' owner_cancelled' }],
    ['idempotency key', { idempotencyKey: 'cancel:subprocess:3 ' }],
    ['correlation id', { correlationId: ' parent-run:tool-call-3' }],
  ])('rejects a padded %s instead of silently canonicalizing it', (_label, overrides) => {
    const candidate = precondition(overrides)
    expect(() =>
      validateSubprocessCancellationPrecondition({
        dispatch: subprocessEnvelope(),
        precondition: candidate,
      })
    ).toThrow('SUBPROCESS_CONTRACT_INVALID')
  })

  it('commits cancellation before requesting best-effort abort when no terminal result won', () => {
    expect(
      decideSubprocessCancelVsComplete({
        precondition: precondition(),
        snapshot: { terminalCommit: 'none', cancellationVersion: 3 },
      })
    ).toEqual({ kind: 'commit_cancellation', nextCancellationVersion: 4, abortAfterCommit: true })
  })

  it('returns already-completed when result commit wins and exact duplicate when cancellation wins', () => {
    expect(
      decideSubprocessCancelVsComplete({
        precondition: precondition(),
        snapshot: { terminalCommit: 'result', cancellationVersion: 3, resultId: 'result:1' },
      })
    ).toEqual({ kind: 'already_completed', cancellationVersion: 3, resultId: 'result:1' })
    expect(
      decideSubprocessCancelVsComplete({
        precondition: precondition(),
        snapshot: {
          terminalCommit: 'cancellation',
          cancellationVersion: 4,
          cancellationIdempotencyKey: 'cancel:subprocess:3',
        },
      })
    ).toEqual({ kind: 'duplicate_cancellation', cancellationVersion: 4, abortAfterCommit: false })
  })

  it('rejects stale or differently won cancellation races without choosing late-result storage', () => {
    expect(
      decideSubprocessCancelVsComplete({
        precondition: precondition({ expectedVersion: 2 }),
        snapshot: { terminalCommit: 'none', cancellationVersion: 3 },
      })
    ).toEqual({ kind: 'state_conflict', reason: 'stale_version' })
    expect(
      decideSubprocessCancelVsComplete({
        precondition: precondition({ expectedVersion: 4 }),
        snapshot: {
          terminalCommit: 'cancellation',
          cancellationVersion: 4,
          cancellationIdempotencyKey: 'cancel:another',
        },
      })
    ).toEqual({ kind: 'state_conflict', reason: 'different_cancellation_won' })
  })

  it('makes parent cancellation subprocess-only and never cascades requester cancellation to employee delegation', () => {
    expect(SUBPROCESS_PARENT_CANCELLATION_SEMANTICS).toEqual({
      nonterminalSubprocess: 'cancel_after_parent_commit',
      terminalSubprocess: 'preserve_terminal_winner',
      employeeDelegation: 'never_cascade',
      runtimeAbort: 'best_effort_after_cancellation_commit',
    })
  })
})

describe('P12 cancellation authority source boundary', () => {
  it('keeps model-selected cancellation behind one injected CoreEngine atomic port', () => {
    expect(authoritySource).toContain('CoreEngineSubprocessCancellationTransactionPort')
    expect(authoritySource).toContain('persistCancellationIfStillAuthorized(input:')
    // #1101 wired the production authority to real ports and removed the hardcoded
    // `cancellationReady: false` default this used to match. The property it guards is
    // unchanged and is now enforced at the fence instead of by a literal: cancellation is
    // refused unless the caller supplies BOTH the readiness flag and the transaction port.
    // Assert that fence, not the vanished default -- a source-text guard that pins a literal
    // breaks on every legitimate refactor while a guard on the refusal keeps meaning.
    expect(authoritySource).toContain(
      'if (!this.options.cancellationReady || !this.options.cancellationTransactionPort)'
    )
    expect(authoritySource).not.toMatch(/cancellationReady:\s*true/)
    expect(authoritySource).toContain('type: typeof SUBPROCESS_CANCEL_INTENT')
    expect(authoritySource).toContain('type: typeof SUBPROCESS_CANCEL_ACTION')
    expect(authoritySource).not.toMatch(
      /from ['"][^'"]*(?:config\/database|kysely|\/loop|heartbeat|runtimeEvents|BrokerRunAbortRegistry|tools\/(?:registry|schema|metadata)|server|routes)[^'"]*['"]/i
    )
    expect(authoritySource).not.toMatch(
      /insertInto|updateTable|deleteFrom|emitRuntimeEvent|AbortController|\.abort\(|registerTool/
    )
  })

  it('requires commit-time database lease and terminal OCC rechecks without caller-time authorization', () => {
    expect(authoritySource).toContain('leaseMustBeUnexpiredAtCommit: true')
    expect(authoritySource).toContain('runMustBeUnfinishedAtCommit: true')
    expect(authoritySource).toContain("expectedTerminalCommit: 'none'")
    expect(authoritySource).not.toContain('leaseMustExpireAfter')
    expect(authoritySource.indexOf('validateCancellationFence({')).toBeLessThan(
      authoritySource.indexOf('await trx.persistCancellationIfStillAuthorized({')
    )
  })

  it('keeps subprocess.cancelled reserved and non-emittable until a verified producer exists', () => {
    expect(isReservedRuntimeEventType('subprocess.cancelled')).toBe(true)
    expect(isEmittableRuntimeEventType('subprocess.cancelled')).toBe(false)
    expect(authoritySource).not.toContain('subprocess.cancelled')
  })

  it('keeps late post-cancellation storage unresolved and recommends a separate append-only ledger', () => {
    expect(cancellationSource).toContain('interface LatePostCancellationResultPersistencePort')
    expect(cancellationSource).toContain('append-only late-result ledger')
    expect(cancellationSource).toContain('callers must fail closed when this port is unavailable')
    expect(authoritySource).not.toContain('persistLatePostCancellationResult')
  })

  it('preserves the cancelled terminal winner so a later completion cannot overwrite it', () => {
    expect(resultPersistenceSource).toContain(
      "existing.terminal_status === 'cancelled' && candidate.terminal_status !== 'cancelled'"
    )
    // The late output leaves the terminal-result transaction without a delivery and is handed only
    // to the append-only ledger (AR10-DRAIN); nothing rewrites or reopens the cancellation.
    expect(resultPersistenceSource).toContain(
      "return { status: 'late_after_cancellation' as const, cancelled: existing, dispatch }"
    )
    expect(resultPersistenceSource).toContain(
      'recordLatePostCancellationResultInDatabase(this.db, {'
    )
  })

  it('does not use locale-sensitive ordering in cancellation identities or replay', () => {
    expect(`${authoritySource}\n${cancellationSource}`).not.toContain('localeCompare')
  })
})
