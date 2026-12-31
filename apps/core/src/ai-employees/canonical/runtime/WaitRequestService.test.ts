import { describe, expect, it } from 'vitest'

import {
  WAIT_KINDS,
  WAIT_KINDS_WITHOUT_PRODUCER,
  WAIT_KINDS_WITH_PLANNED_PRODUCER,
  generateResumeToken,
  hashResumeToken,
  isWaitKind,
  mapWaitRow,
  messageReplyWaitPolicy,
  planOpenWait,
  systemWaitMechanicAllowsKind,
  waitKindDefaults,
  type WaitKind,
} from './WaitRequestService'

const NOW = new Date('2026-08-14T12:00:00.000Z')

function refs() {
  return {
    tenantId: '11111111-1111-4111-8111-111111111111',
    sessionId: '22222222-2222-4222-8222-222222222222',
  }
}

describe('wait kind taxonomy', () => {
  it('covers exactly the approved wait kinds', () => {
    expect([...WAIT_KINDS]).toEqual([
      'human_question',
      'human_approval',
      'oauth_authorization',
      'timer',
      'dependency',
      'subprocess',
      'message_reply',
      'external_event',
      'rate_limit',
    ])
  })

  it('names the kinds without a producer instead of leaving them implicit', () => {
    // The table is schema-ready for all eight, but only three get a caller at wiring time.
    // This assertion exists so that adding a producer forces the gap list to be updated.
    expect([...WAIT_KINDS_WITH_PLANNED_PRODUCER]).toEqual(['human_question', 'dependency', 'timer'])
    expect([...WAIT_KINDS_WITHOUT_PRODUCER]).toEqual([
      'human_approval',
      'oauth_authorization',
      'subprocess',
      'message_reply',
      'external_event',
      'rate_limit',
    ])
  })

  it('partitions the kind list without overlap or omission', () => {
    const union = new Set([...WAIT_KINDS_WITH_PLANNED_PRODUCER, ...WAIT_KINDS_WITHOUT_PRODUCER])
    expect(union.size).toBe(WAIT_KINDS.length)
    expect([...union].sort()).toEqual([...WAIT_KINDS].sort())
  })

  it('recognises known kinds and rejects unknown ones', () => {
    expect(isWaitKind('timer')).toBe(true)
    expect(isWaitKind('human_question')).toBe(true)
    expect(isWaitKind('webhook')).toBe(false)
  })

  it('never parks a message that does not expect a reply', () => {
    expect(messageReplyWaitPolicy(false)).toEqual({ openWait: false })
  })

  it('parks an expected reply without inventing a timer or deadline', () => {
    expect(messageReplyWaitPolicy(true)).toEqual({
      openWait: true,
      kind: 'message_reply',
      wakeAt: null,
      deadlineAt: null,
      escalation: 'notify',
    })
  })
})

describe('per-kind defaults', () => {
  it('escalates approvals and leaves timers silent', () => {
    expect(waitKindDefaults('human_approval').escalation).toBe('escalate')
    expect(waitKindDefaults('timer').escalation).toBe('none')
  })

  it('gives approvals a deadline and leaves open-ended kinds without one', () => {
    expect(waitKindDefaults('human_approval').deadlineMs).toBe(24 * 60 * 60 * 1000)
    expect(waitKindDefaults('timer').deadlineMs).toBeNull()
    expect(waitKindDefaults('dependency').deadlineMs).toBeNull()
    expect(waitKindDefaults('human_question').deadlineMs).toBeNull()
  })

  it('defines a default for every kind', () => {
    for (const kind of WAIT_KINDS) {
      const defaults = waitKindDefaults(kind)
      expect(['none', 'notify', 'escalate']).toContain(defaults.escalation)
    }
  })
})

describe('closed runtime mechanics allowlist', () => {
  it('allows mechanics to resolve only their already-authorized wait families', () => {
    expect(systemWaitMechanicAllowsKind('timer', 'timer')).toBe(true)
    expect(systemWaitMechanicAllowsKind('dependency', 'dependency')).toBe(true)
    expect(systemWaitMechanicAllowsKind('reply', 'human_question')).toBe(true)
    expect(systemWaitMechanicAllowsKind('reply', 'message_reply')).toBe(true)
    expect(systemWaitMechanicAllowsKind('result', 'subprocess')).toBe(true)
    expect(systemWaitMechanicAllowsKind('result', 'external_event')).toBe(true)
  })

  it('forbids mechanics from choosing a different wait authority', () => {
    expect(systemWaitMechanicAllowsKind('timer', 'human_question')).toBe(false)
    expect(systemWaitMechanicAllowsKind('dependency', 'timer')).toBe(false)
    expect(systemWaitMechanicAllowsKind('reply', 'dependency')).toBe(false)
    expect(systemWaitMechanicAllowsKind('result', 'human_approval')).toBe(false)
  })
})

describe('planOpenWait', () => {
  it('applies the per-kind escalation and deadline defaults', () => {
    const planned = planOpenWait(
      { kind: 'human_approval', refs: refs() },
      { sessionVersion: 3, now: NOW }
    )
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.row.escalation).toBe('escalate')
    expect(planned.row.deadline_at).toEqual(new Date('2026-08-15T12:00:00.000Z'))
    expect(planned.row.status).toBe('open')
    expect(planned.row.expected_session_version).toBe(3)
  })

  it('lets an explicit null deadline opt out of the per-kind default', () => {
    const planned = planOpenWait(
      { kind: 'human_approval', refs: refs(), deadlineAt: null },
      { sessionVersion: 1, now: NOW }
    )
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.row.deadline_at).toBeNull()
  })

  it('records the live session version as the OCC fence', () => {
    const planned = planOpenWait(
      { kind: 'dependency', refs: refs() },
      { sessionVersion: 9, now: NOW }
    )
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.row.expected_session_version).toBe(9)
  })

  it('rejects a caller-supplied fence that disagrees with the live session version', () => {
    const planned = planOpenWait(
      { kind: 'dependency', refs: refs(), expectedSessionVersion: 4 },
      { sessionVersion: 9, now: NOW }
    )
    expect(planned).toEqual({ ok: false, reason: 'session_version_mismatch' })
  })

  it('refuses a timer without a wake time', () => {
    // A timer with no wake_at can never fire, so it would park the session forever.
    const planned = planOpenWait({ kind: 'timer', refs: refs() }, { sessionVersion: 1, now: NOW })
    expect(planned).toEqual({ ok: false, reason: 'timer_requires_wake_at' })
  })

  it('accepts a timer with a wake time', () => {
    const wakeAt = new Date(NOW.getTime() + 60_000)
    const planned = planOpenWait(
      { kind: 'timer', refs: refs(), wakeAt },
      { sessionVersion: 1, now: NOW }
    )
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.row.wake_at).toEqual(wakeAt)
  })

  it('refuses a wait that would expire before it could wake', () => {
    const planned = planOpenWait(
      {
        kind: 'timer',
        refs: refs(),
        wakeAt: new Date(NOW.getTime() + 120_000),
        deadlineAt: new Date(NOW.getTime() + 60_000),
      },
      { sessionVersion: 1, now: NOW }
    )
    expect(planned).toEqual({ ok: false, reason: 'wake_at_after_deadline' })
  })

  it('rejects an unknown kind', () => {
    const planned = planOpenWait(
      { kind: 'webhook' as WaitKind, refs: refs() },
      { sessionVersion: 1, now: NOW }
    )
    expect(planned).toEqual({ ok: false, reason: 'unknown_kind' })
  })

  it('carries the origin references through and defaults the optional ones to null', () => {
    const planned = planOpenWait(
      {
        kind: 'human_question',
        refs: { ...refs(), runId: '33333333-3333-4333-8333-333333333333', callId: 'call_7' },
        payload: { ask_id: '44444444-4444-4444-8444-444444444444' },
      },
      { sessionVersion: 1, now: NOW }
    )
    expect(planned.ok).toBe(true)
    if (!planned.ok) return
    expect(planned.row.run_id).toBe('33333333-3333-4333-8333-333333333333')
    expect(planned.row.step_id).toBeNull()
    expect(planned.row.call_id).toBe('call_7')
    expect(planned.row.payload_json).toEqual({ ask_id: '44444444-4444-4444-8444-444444444444' })
  })

  it('mints a distinct resume token per wait when none is supplied', () => {
    const first = planOpenWait(
      { kind: 'dependency', refs: refs() },
      { sessionVersion: 1, now: NOW }
    )
    const second = planOpenWait(
      { kind: 'dependency', refs: refs() },
      { sessionVersion: 1, now: NOW }
    )
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(first.resumeToken).not.toBe(second.resumeToken)
    expect(first.row.resume_token_hash).toBe(hashResumeToken(first.resumeToken))
    expect(first.row.resume_token_hash).not.toBe(first.resumeToken)
    expect(first.row.request_id).not.toBe(second.row.request_id)
  })
})

describe('generateResumeToken', () => {
  it('produces an opaque high-entropy url-safe token', () => {
    const token = generateResumeToken()
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(token.length).toBeGreaterThanOrEqual(43)
    expect(new Set(Array.from({ length: 50 }, () => generateResumeToken())).size).toBe(50)
  })
})

describe('mapWaitRow', () => {
  const row = {
    request_id: '55555555-5555-4555-8555-555555555555',
    tenant_id: refs().tenantId,
    session_id: refs().sessionId,
    run_id: null,
    step_id: null,
    call_id: null,
    kind: 'dependency',
    payload_json: { reason: 'waiting on sibling task' },
    wake_at: null,
    deadline_at: null,
    escalation: 'none',
    resume_token_hash: hashResumeToken('token'),
    expected_session_version: 2,
    status: 'open',
    resolution_json: null,
    created_at: NOW,
    updated_at: NOW,
    resolved_at: null,
  }

  it('narrows the unconstrained text columns into their unions', () => {
    const wait = mapWaitRow(row)
    expect(wait.kind).toBe('dependency')
    expect(wait.status).toBe('open')
    expect(wait.escalation).toBe('none')
    expect(wait.payload).toEqual({ reason: 'waiting on sibling task' })
    expect(wait.resolution).toBeNull()
  })

  it('surfaces an out-of-union value instead of silently coercing it', () => {
    // The SQL columns deliberately carry no CHECK constraint (not deparse-stable), so a bad value
    // is possible in principle and must be loud.
    expect(() => mapWaitRow({ ...row, kind: 'webhook' })).toThrow(/unknown kind "webhook"/)
    expect(() => mapWaitRow({ ...row, status: 'paused' })).toThrow(/unknown status "paused"/)
    expect(() => mapWaitRow({ ...row, escalation: 'page' })).toThrow(/unknown escalation "page"/)
  })

  it('normalises a non-object payload to an empty record', () => {
    expect(mapWaitRow({ ...row, payload_json: null }).payload).toEqual({})
    expect(mapWaitRow({ ...row, payload_json: [1, 2] }).payload).toEqual({})
  })
})
