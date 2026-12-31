import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  assertEmittableRuntimeEventType,
  isEmittableRuntimeEventType,
  isReservedRuntimeEventType,
  isRuntimeEventType,
  ReservedRuntimeEventTypeError,
  RESERVED_EVENT_TYPES,
  RUNTIME_EVENT_TYPES,
  UnknownRuntimeEventTypeError,
  type AnyRuntimeEventDraft,
  type EmittableRuntimeEventType,
  type ReservedRuntimeEventType,
  type RunFailedPayload,
  type RunStartedPayload,
  type SubprocessResultAvailablePayload,
  type RuntimeEventDraft,
  type RuntimeEventPayloadMap,
  type RuntimeEventType,
} from './runtimeEvents'

/**
 * The union is a frozen contract, so this suite treats it as one: it asserts the exact membership
 * rather than a count, so that adding or renaming a type shows up here as a readable diff and has
 * to be an intentional edit in the same PR.
 */
describe('runtime event union', () => {
  const EXPECTED_TYPES: RuntimeEventType[] = [
    'session.started',
    'session.waiting',
    'session.resumed',
    'session.completed',
    'run.started',
    'run.completed',
    'run.yielded',
    'run.cancelled',
    'run.failed',
    'step.started',
    'step.completed',
    'step.failed',
    'tool.requested',
    'tool.progress',
    'tool.completed',
    'tool.failed',
    'wait.opened',
    'wait.resolved',
    'wait.expired',
    'command.received',
    'command.applied',
    'subprocess.started',
    'subprocess.completed',
    'subprocess.failed',
    'subprocess.cancelled',
    'subprocess.delivery_blocked',
    'team.message.sent',
    'team.message.delivered',
    'team.message.delivery_blocked',
    'team.message.replied',
    'team.message.closed',
    'team.work.delegated',
    'team.work.started',
    'team.work.completed',
    'team.work.failed',
    'team.work.released',
    'team.work.available',
    'team.work.claimed',
    'team.work.claim_failed',
    'team.review.requested',
    'team.review.accepted',
    'team.review.rejected',
    'team.review.revision_requested',
    'team.completion.blocked',
    'team.idle.blocked',
    'compaction.started',
    'compaction.completed',
    'harness.intervention',
  ]

  it('contains exactly the frozen v1 vocabulary', () => {
    expect([...RUNTIME_EVENT_TYPES]).toEqual(EXPECTED_TYPES)
  })

  it('declares no duplicates', () => {
    expect(new Set(RUNTIME_EVENT_TYPES).size).toBe(RUNTIME_EVENT_TYPES.length)
  })

  it('gives every type a payload contract', () => {
    // Type-level exhaustiveness is proven inside the module; this is the runtime companion, so a
    // payload map edited by hand cannot silently lose a member.
    const payloadKeys: (keyof RuntimeEventPayloadMap)[] = [...RUNTIME_EVENT_TYPES]
    expect(payloadKeys.sort()).toEqual([...EXPECTED_TYPES].sort())
  })

  it('recognises members and rejects non-members', () => {
    expect(isRuntimeEventType('run.started')).toBe(true)
    expect(isRuntimeEventType('run.exploded')).toBe(false)
    expect(isRuntimeEventType('')).toBe(false)
    expect(isRuntimeEventType(null)).toBe(false)
    expect(isRuntimeEventType(42)).toBe(false)
  })
})

describe('reserved types', () => {
  it('keeps only unimplemented vocabulary reserved', () => {
    expect([...RESERVED_EVENT_TYPES].sort()).toEqual([
      'compaction.completed',
      'compaction.started',
      'subprocess.cancelled',
      'subprocess.started',
      'team.completion.blocked',
      'team.idle.blocked',
      'team.message.closed',
      'team.message.delivered',
      'team.message.delivery_blocked',
      'team.message.replied',
      'team.message.sent',
      'team.work.available',
      'team.work.claim_failed',
      'team.work.claimed',
      'team.work.delegated',
      'team.work.failed',
      'team.work.released',
      'team.work.started',
    ])
  })

  it('treats reserved types as declared but not emittable', () => {
    for (const type of RESERVED_EVENT_TYPES) {
      expect(isRuntimeEventType(type)).toBe(true)
      expect(isReservedRuntimeEventType(type)).toBe(true)
      expect(isEmittableRuntimeEventType(type)).toBe(false)
    }
  })

  it('treats every non-reserved member as emittable', () => {
    const emittable = RUNTIME_EVENT_TYPES.filter((type) => !RESERVED_EVENT_TYPES.has(type))
    // The literal is the point of the assertion -- it makes newly emittable vocabulary a
    // reviewable diff rather than deriving the expected count from the array under test.
    expect(emittable.length).toBe(29)
    for (const type of emittable) {
      expect(isEmittableRuntimeEventType(type)).toBe(true)
    }
  })

  it('refuses a reserved type at runtime with a typed, non-retryable error', () => {
    let thrown: unknown
    try {
      assertEmittableRuntimeEventType('subprocess.started')
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(ReservedRuntimeEventTypeError)
    const error = thrown as ReservedRuntimeEventTypeError
    expect(error.code).toBe('RUNTIME_EVENT_TYPE_RESERVED')
    expect(error.retryable).toBe(false)
    expect(error.eventType).toBe('subprocess.started')
  })

  it('refuses a type outside the union with a distinct error', () => {
    let thrown: unknown
    try {
      assertEmittableRuntimeEventType('run.exploded')
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(UnknownRuntimeEventTypeError)
    expect((thrown as UnknownRuntimeEventTypeError).code).toBe('RUNTIME_EVENT_TYPE_UNKNOWN')
  })

  it('accepts an emittable type', () => {
    expect(() => assertEmittableRuntimeEventType('run.started')).not.toThrow()
  })
})

/**
 * Compile-time half of "unlisted or reserved type cannot be emitted".
 *
 * Two mechanisms, because they fail differently.
 *
 * The `assertType` proofs are structural: they stop compiling the moment the union or the reserved
 * exclusion changes shape, and they do not care where the compiler chooses to report an error.
 *
 * The `@ts-expect-error` lines assert that one specific bad *value* is rejected, and each is kept to
 * a single line on purpose. The directive suppresses only the line immediately following it, so
 * inside a multi-line object literal the real error lands two or three lines further down, escapes
 * the directive, and gets reported alongside a second "unused '@ts-expect-error'" complaint. That is
 * exactly how the first draft of this suite failed, so the shape here is load-bearing, not style.
 *
 * Run under `apps/core/tsconfig.tests.json` — vitest does not typecheck.
 */

/**
 * Compiles only when `T` resolves to exactly `true`.
 *
 * `T` is bound to an optional parameter rather than left signature-only so it counts as used; the
 * parameter is never passed at any call site.
 */
function assertType<T extends true>(_proof?: T): void {
  void _proof
}
type Extends<A, B> = A extends B ? true : false
type Not<T extends boolean> = T extends true ? false : true

describe('compile-time union enforcement', () => {
  it('declares reserved types without making them emittable', () => {
    assertType<Extends<ReservedRuntimeEventType, RuntimeEventType>>()
    assertType<Not<Extends<ReservedRuntimeEventType, EmittableRuntimeEventType>>>()
    assertType<Not<Extends<'subprocess.started', EmittableRuntimeEventType>>>()
    assertType<Not<Extends<'team.work.failed', EmittableRuntimeEventType>>>()
    assertType<Not<Extends<'compaction.completed', EmittableRuntimeEventType>>>()

    expect(RESERVED_EVENT_TYPES.size).toBe(18)
  })

  it('admits ordinary types and refuses unlisted ones', () => {
    assertType<Extends<'run.started', EmittableRuntimeEventType>>()
    assertType<Extends<'wait.expired', EmittableRuntimeEventType>>()
    assertType<Extends<'subprocess.completed', EmittableRuntimeEventType>>()
    assertType<Extends<'subprocess.failed', EmittableRuntimeEventType>>()
    assertType<Extends<'subprocess.delivery_blocked', EmittableRuntimeEventType>>()
    assertType<Extends<'team.work.completed', EmittableRuntimeEventType>>()
    assertType<Extends<'team.review.requested', EmittableRuntimeEventType>>()
    assertType<Extends<'team.review.accepted', EmittableRuntimeEventType>>()
    assertType<Extends<'team.review.rejected', EmittableRuntimeEventType>>()
    assertType<Extends<'team.review.revision_requested', EmittableRuntimeEventType>>()
    assertType<Not<Extends<'run.exploded', RuntimeEventType>>>()

    expect(isEmittableRuntimeEventType('team.work.completed')).toBe(true)
  })

  it('lets a draft carry only emittable types', () => {
    // The property that makes `emitRuntimeEvent({ type: 'subprocess.started' })` a compile error.
    assertType<Extends<AnyRuntimeEventDraft['type'], EmittableRuntimeEventType>>()
    assertType<Not<Extends<ReservedRuntimeEventType, AnyRuntimeEventDraft['type']>>>()

    expect(true).toBe(true)
  })

  it('keeps expected_next_within_ms out of caller drafts', () => {
    assertType<Not<Extends<'expected_next_within_ms', keyof RuntimeEventDraft<'run.started'>>>>()

    expect(true).toBe(true)
  })

  it('rejects reserved and unlisted values', () => {
    // @ts-expect-error reserved types are excluded from EmittableRuntimeEventType
    const reserved: EmittableRuntimeEventType = 'subprocess.started'
    // @ts-expect-error not a member of the closed union at all
    const unlisted: RuntimeEventType = 'run.exploded'

    expect([reserved, unlisted]).toHaveLength(2)
  })

  it('binds each type to its own payload', () => {
    // @ts-expect-error run.failed payloads must carry retryable and error_code
    const missing: RunFailedPayload = { status_key: 'failed' }
    const complete: RunFailedPayload = {
      status_key: 'failed',
      retryable: true,
      error_code: 'RUN_TIMEOUT',
    }
    const draft: RuntimeEventDraft<'run.failed'> = {
      tenant_id: 't',
      session_id: 's',
      type: 'run.failed',
      payload_json: complete,
    }
    const reviewRejected: RuntimeEventDraft<'team.review.rejected'> = {
      tenant_id: '10000000-0000-4000-8000-000000000001',
      session_id: '10000000-0000-4000-8000-000000000002',
      type: 'team.review.rejected',
      payload_json: {
        schema: 'sara.team-review-action.v1',
        status_key: 'in_progress',
        action_log_id: '10000000-0000-4000-8000-000000000003',
        request_action_log_id: '10000000-0000-4000-8000-000000000004',
        work_ref: { ref_kind: 'task', ref_id: '10000000-0000-4000-8000-000000000005' },
        review_ref: {
          ref_kind: 'team_review',
          ref_id: '10000000-0000-4000-8000-000000000004',
        },
        review_version: 2,
        review_state: 'rejected',
        review_snapshot_hash: 'a'.repeat(64),
        result_content_hashes: [],
        recipient_roles: ['responsible'],
      },
    }
    const workCompleted: RuntimeEventDraft<'team.work.completed'> = {
      tenant_id: '10000000-0000-4000-8000-000000000001',
      session_id: '10000000-0000-4000-8000-000000000002',
      type: 'team.work.completed',
      payload_json: {
        schema: 'sara.team-work-completed.v1',
        status_key: 'done',
        action_log_id: '10000000-0000-4000-8000-000000000003',
        recipient_role: 'response_owner',
        delegation_ref: {
          ref_kind: 'work_delegation',
          ref_id: '10000000-0000-4000-8000-000000000004',
        },
        work_ref: { ref_kind: 'task', ref_id: '10000000-0000-4000-8000-000000000005' },
        parent_work_ref: { ref_kind: 'task', ref_id: '10000000-0000-4000-8000-000000000006' },
        result_ref: { ref_kind: 'task_result', ref_id: '10000000-0000-4000-8000-000000000007' },
        result_content_hash: 'a'.repeat(64),
        review_binding: {
          review_ref: { ref_kind: 'team_review', ref_id: '10000000-0000-4000-8000-000000000008' },
          review_version: 2,
          review_state: 'accepted',
          review_snapshot_hash: 'b'.repeat(64),
        },
      },
    }

    expect([missing, complete, draft, reviewRejected, workCompleted]).toHaveLength(5)
    expect(reviewRejected.payload_json.status_key).toBe('in_progress')
    expect(workCompleted.payload_json.recipient_role).toBe('response_owner')
  })

  it('keeps needs_input terminal availability distinct from successful work completion', () => {
    const payload: SubprocessResultAvailablePayload = {
      status_key: 'needs_input',
      state: 'needs_input',
      subject_ref: { ref_kind: 'subprocess', ref_id: 'subprocess-1' },
      result_ref: { ref_kind: 'subprocess_result', ref_id: 'result-1' },
    }
    const draft: RuntimeEventDraft<'subprocess.completed'> = {
      tenant_id: 'tenant-1',
      session_id: 'owner-session-1',
      type: 'subprocess.completed',
      payload_json: payload,
    }

    expect(draft.payload_json.status_key).toBe('needs_input')
    expect(draft.payload_json.status_key).not.toBe('completed')
  })

  it('rejects a status_key outside the frozen vocabulary', () => {
    // @ts-expect-error 'nearly_done' is not a StatusKey
    const badStatus: RunStartedPayload = { status_key: 'nearly_done', run_index: 1 }

    expect(badStatus).toBeDefined()
  })
})

/**
 * Payload hygiene — a lint-style test over this module's own source text.
 *
 * Payloads carry refs and ids only. The failure this guards against is not malice but drift: it is
 * genuinely convenient, mid-debugging, to add `prompt` or `full_result` to a payload "just for
 * now", and an event log is exactly the wrong place for it — it is long-lived, widely readable, and
 * shipped to clients. Reading the source is deliberate: a type-level check cannot see a field that
 * someone is about to add, but a name check fails the moment they add it.
 */
describe('payload hygiene', () => {
  const source = readFileSync(join(__dirname, 'runtimeEvents.ts'), 'utf8')

  /** Field names, from the interface bodies only. */
  const declaredFields = [...source.matchAll(/^\s{2}(?:readonly\s+)?([a-z_][A-Za-z0-9_]*)\??:/gm)]
    .map((match) => match[1])
    .filter((name) => name !== 'constructor')

  const FORBIDDEN = [
    /prompt/i,
    /secret/i,
    /credential/i,
    /password/i,
    /api_?key/i,
    /full_?result/i,
    /raw_?result/i,
    /^body$/i,
    // `token` is matched only in credential shapes. A bare /token/i would also condemn
    // `tokens_before` / `tokens_after`, which are token *counts* on the compaction payload — a
    // number, not a secret. Being specific here keeps the guard sharp: a pattern that cries wolf
    // over legitimate fields is one someone eventually loosens wholesale.
    /^tokens?$/i,
    /(?:access|refresh|auth|bearer|session|id)_tokens?$/i,
  ]

  it('finds the payload fields it is meant to be checking', () => {
    // Guards the guard: a regex that silently matches nothing would make this suite vacuous.
    expect(declaredFields.length).toBeGreaterThan(30)
    expect(declaredFields).toContain('tool_key')
    expect(declaredFields).toContain('status_key')
    expect(declaredFields).toContain('payload_json')
  })

  const offendingNames = (names: string[]) =>
    names.filter((name) => FORBIDDEN.some((pattern) => pattern.test(name)))

  it('declares no field named like a prompt, a secret, or a full result', () => {
    expect(offendingNames(declaredFields)).toEqual([])
  })

  it('still condemns the names it exists to condemn', () => {
    // Proves the narrowed token pattern did not defang the whole rule.
    expect(
      offendingNames([
        'prompt',
        'system_prompt',
        'token',
        'access_token',
        'refresh_tokens',
        'client_secret',
        'password',
        'api_key',
        'full_result',
        'raw_result',
        'body',
      ])
    ).toHaveLength(11)
  })

  it('permits token counts, which are numbers rather than credentials', () => {
    expect(offendingNames(['tokens_before', 'tokens_after'])).toEqual([])
  })

  it('carries no field typed as free-form content outside VerbatimContent', () => {
    // Only VerbatimContent may hold a bare content string; everything else references or keys.
    const contentValueOccurrences = source.match(/content_value/g) ?? []
    expect(contentValueOccurrences.length).toBe(1)
  })
})
