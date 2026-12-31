import { describe, expect, it } from 'vitest'
import {
  describeResearchProbe,
  getCanonicalAgentAtomicContextReadGateStatus,
  getCanonicalAgentToolGatedReason,
  type CanonicalAgentAtomicContextReadGate,
} from './availability'

const tenantId = '10000000-0000-4000-8000-000000000001'

function contextReadGate(
  overrides: Partial<CanonicalAgentAtomicContextReadGate> = {}
): CanonicalAgentAtomicContextReadGate {
  const profile = overrides.profile ?? 'current'
  return {
    tenant_id: tenantId,
    consumer: 'chat',
    profile,
    capability_id: 'atomic-context.read',
    capability_version: '1.0.0',
    cell_id: `au4.context-read.${profile.replace('_', '-')}.v1`,
    state: 'enabled',
    ...overrides,
  }
}

describe('Canonical agent runtime controlled-write tool availability', () => {
  it('fails closed when controlled-write readiness is absent or false', () => {
    expect(getCanonicalAgentToolGatedReason('connected_change_propose')).toMatchObject({
      reason: 'tool_broker_controlled_writes_unavailable',
    })
    expect(
      getCanonicalAgentToolGatedReason('connected_change_propose', {
        toolBrokerControlledWritesReady: false,
      })
    ).toMatchObject({ reason: 'tool_broker_controlled_writes_unavailable' })
  })

  it('explains a withheld action in German with its settings location, without promising availability after a toggle', () => {
    const reason = getCanonicalAgentToolGatedReason('connected_change_propose', {
      toolBrokerControlledWritesReady: false,
    })
    expect(reason?.message).toContain('Einstellungen → Integrationen')
    expect(reason?.message).toContain('nicht zur Verfügung')
    expect(reason?.message).toContain('nicht automatisch')
    expect(reason?.message).not.toContain('Controlled external-change')
  })

  it('allows the proposal-only tool only after tenant-scoped runtime readiness is proven', () => {
    expect(
      getCanonicalAgentToolGatedReason('connected_change_propose', {
        toolBrokerControlledWritesReady: true,
      })
    ).toBeNull()
  })
})

describe('Canonical Chat native research route availability', () => {
  it.each([
    ['opportunity_research', 'opportunityResearchReady', 'opportunityResearchChatBindingReady'],
    ['evidence_dossier_create', 'caseResearchReady', 'caseResearchChatBindingReady'],
  ] as const)(
    'admits %s only with readiness, the durable harness, and its exact binding',
    (tool, readiness, binding) => {
      expect(
        getCanonicalAgentToolGatedReason(
          tool,
          { [readiness]: false, [binding]: true, toolBrokerHarnessReady: true },
          { consumer: 'chat' }
        )
      ).not.toBeNull()
      expect(
        getCanonicalAgentToolGatedReason(
          tool,
          { [readiness]: true, toolBrokerHarnessReady: true },
          { consumer: 'chat' }
        )
      ).not.toBeNull()
      expect(
        getCanonicalAgentToolGatedReason(
          tool,
          { [readiness]: true, [binding]: true, toolBrokerHarnessReady: false },
          { consumer: 'chat' }
        )
      ).not.toBeNull()
      expect(
        getCanonicalAgentToolGatedReason(
          tool,
          { [readiness]: true, [binding]: true, toolBrokerHarnessReady: true },
          { consumer: 'chat' }
        )
      ).toBeNull()
    }
  )
})

describe('Canonical same-employee subprocess availability', () => {
  it('fails closed until the complete P10-P12 creation gate is explicit', () => {
    expect(getCanonicalAgentToolGatedReason('helper_run_start')).toMatchObject({
      reason: 'subprocess_creation_unavailable',
    })
    expect(
      getCanonicalAgentToolGatedReason('helper_run_start', { subprocessCreationReady: false })
    ).toMatchObject({ reason: 'subprocess_creation_unavailable' })
    expect(
      getCanonicalAgentToolGatedReason('helper_run_start', { subprocessCreationReady: true })
    ).toBeNull()
  })

  it('fails closed for cancellation until the same complete P10-P12 subprocess gate is explicit', () => {
    expect(getCanonicalAgentToolGatedReason('helper_run_cancel')).toMatchObject({
      reason: 'subprocess_cancellation_unavailable',
    })
    expect(
      getCanonicalAgentToolGatedReason('helper_run_cancel', { subprocessCreationReady: false })
    ).toMatchObject({ reason: 'subprocess_cancellation_unavailable' })
    expect(
      getCanonicalAgentToolGatedReason('helper_run_cancel', { subprocessCreationReady: true })
    ).toBeNull()
  })
})

describe('Canonical employee mailbox availability', () => {
  it('fails closed until the complete P16 creation gate is explicit', () => {
    expect(getCanonicalAgentToolGatedReason('team_message_send')).toMatchObject({
      reason: 'employee_mailbox_unavailable',
    })
    expect(
      getCanonicalAgentToolGatedReason('team_message_send', { employeeMailboxReady: false })
    ).toMatchObject({ reason: 'employee_mailbox_unavailable' })
    expect(
      getCanonicalAgentToolGatedReason('team_message_send', { employeeMailboxReady: true })
    ).toBeNull()
  })
})

describe('Canonical agent runtime Atomic Context tool availability', () => {
  it('fails closed by default and ignores model/user-style hints', () => {
    expect(getCanonicalAgentToolGatedReason('item_open_questions_read')).toMatchObject({
      reason: 'atomic_context_read_unavailable',
    })
    expect(
      getCanonicalAgentToolGatedReason('item_open_questions_read', {
        atomicContextReadEnabled: true,
        selected_tool_hints: [{ tool_keys: ['item_open_questions_read'] }],
      } as never)
    ).toMatchObject({ reason: 'atomic_context_read_unavailable' })
  })

  it('accepts only the exact enabled server-owned cell for the requested consumer and tenant', () => {
    const gate = contextReadGate()

    expect(
      getCanonicalAgentToolGatedReason(
        'item_open_questions_read',
        { atomicContextReadGates: [gate] },
        { tenant_id: tenantId, consumer: 'chat' }
      )
    ).toBeNull()
    expect(
      getCanonicalAgentToolGatedReason(
        'item_open_questions_read',
        { atomicContextReadGates: [gate] },
        { tenant_id: '10000000-0000-4000-8000-000000000099', consumer: 'chat' }
      )
    ).toMatchObject({ reason: 'atomic_context_read_unavailable' })
    expect(
      getCanonicalAgentToolGatedReason(
        'item_open_questions_read',
        { atomicContextReadGates: [gate] },
        { tenant_id: tenantId, consumer: 'task' }
      )
    ).toMatchObject({ reason: 'atomic_context_read_unavailable' })
  })

  it('keeps shadow evaluation internal and hides disabled or revoked cells', () => {
    for (const state of ['disabled', 'revoked'] as const) {
      expect(
        getCanonicalAgentToolGatedReason(
          'item_open_questions_read',
          { atomicContextReadGates: [contextReadGate({ state })] },
          { tenant_id: tenantId, consumer: 'chat' }
        )
      ).toMatchObject({ reason: 'atomic_context_read_unavailable' })
    }

    expect(
      getCanonicalAgentAtomicContextReadGateStatus(
        { atomicContextReadGates: [contextReadGate({ state: 'shadow' })] },
        { tenant_id: tenantId, consumer: 'chat' }
      )
    ).toBe('shadow')
    expect(
      getCanonicalAgentToolGatedReason(
        'item_open_questions_read',
        { atomicContextReadGates: [contextReadGate({ state: 'shadow' })] },
        { tenant_id: tenantId, consumer: 'chat' }
      )
    ).toMatchObject({ reason: 'atomic_context_read_shadow_only' })
  })

  it('keeps an undetermined cell unavailable to the model without calling it disabled', () => {
    const gate = contextReadGate({ state: 'undetermined' })

    expect(
      getCanonicalAgentAtomicContextReadGateStatus(
        { atomicContextReadGates: [gate] },
        { tenant_id: tenantId, consumer: 'chat' }
      )
    ).toBe('unavailable')
    expect(
      getCanonicalAgentToolGatedReason(
        'item_open_questions_read',
        { atomicContextReadGates: [gate] },
        { tenant_id: tenantId, consumer: 'chat' }
      )
    ).toMatchObject({ reason: 'atomic_context_read_unavailable' })
  })

  it('does not accept a valid gate without exact server-owned surface context', () => {
    const gate = contextReadGate()

    expect(getCanonicalAgentAtomicContextReadGateStatus({ atomicContextReadGates: [gate] })).toBe(
      'unavailable'
    )
    expect(
      getCanonicalAgentToolGatedReason('item_open_questions_read', { atomicContextReadGates: [gate] })
    ).toMatchObject({ reason: 'atomic_context_read_unavailable' })
  })
})

describe('shared research readiness report', () => {
  it.each([
    [true, 'determined', 'available'],
    [false, 'determined', 'withheld'],
    [true, 'undetermined', 'available_unverified'],
    [false, 'undetermined', 'withheld_unverified'],
  ] as const)(
    'preserves ready=%s and probe=%s without changing admission',
    (ready, probe_status, decision) => {
      const input = { ready, probe_status, probe_error: 'private SQL credential diagnostic' }
      const report = describeResearchProbe('memory_firewall', input)
      expect(report).toEqual({
        capability: 'memory_firewall',
        probe_status,
        probe_error: null,
        decision,
      })
      expect(
        getCanonicalAgentToolGatedReason('knowledge_entry_propose', {
          memoryFirewallReady: ready,
          memoryFirewallReadiness: report,
        })
      ).toEqual(
        getCanonicalAgentToolGatedReason('knowledge_entry_propose', { memoryFirewallReady: ready })
      )
    }
  )
})
