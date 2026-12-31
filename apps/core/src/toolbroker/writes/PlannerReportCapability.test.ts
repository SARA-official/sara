import { beforeEach, describe, expect, it, vi } from 'vitest'

const rollout = vi.hoisted(() => vi.fn(async () => ({ execution_allowed: true })))
vi.mock('../rollout/ToolBrokerRolloutService', () => ({ ToolBrokerRolloutService: class {
  getEffectiveRollout = rollout
} }))
const report = vi.hoisted(() => vi.fn())
vi.mock('../../services/PlannerReportService', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/PlannerReportService')>(),
  PLANNER_REPORT_OWNER_TENANT_ID: '00000000-0000-4000-8000-000000000001',
  PlannerReportService: class { report = report },
  PlannerReportError: class extends Error {},
}))
import { executePlannerReportCapability, plannerReportCapabilityEntry, plannerReportCapabilityAvailability } from './PlannerReportCapability'
import { projectModelMetadata } from '../../ai-employees/canonical/glossary/modelView'
import { MODEL_GLOSSARY_FIELDS } from '../../ai-employees/canonical/glossary/registry'
import { resolveRegisteredInternalWritePolicy, resolveToolBrokerWritePolicy } from './policy'
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared'

const owner = '00000000-0000-4000-8000-000000000001'
const ctx = (): CanonicalAgentExecutorContext => ({ db: {} as CanonicalAgentExecutorContext['db'], input: { tenantId: owner, agentId: 'agent', userId: 'user', toolName: 'planner_report', payload: {},
  runtime: { sessionId: 'session', runId: 'run', chatThreadId: 'thread', chatTurnId: 'turn',
    sourceMessageId: 'message', stepId: 'step', runLeaseOwner: 'lease', runLeaseGeneration: 1 } },
  parsed: { data: { topic: 'test', wording: 'Original', steps: [], evidence_refs: [] } } })

describe('planner_report Registry-only internal write', () => {
  beforeEach(() => {
    report.mockReset(); rollout.mockResolvedValue({ execution_allowed: true })
    report.mockResolvedValue({ status: 'received', note_name: 'sara-to-session-workspace-test.md',
      received_at_utc: '2026-10-29T18:00:00Z', redacted: false, canonical_receipt: true, occurrence_added: true, occurrences: 1 })
  })
  it('accepts only named recipients and preserves the strict write authority schema', () => {
    const entry = plannerReportCapabilityEntry()
    expect(entry.metadata.effect).toBe('write_internal')
    expect(entry.handlerKind).toBe('broker_internal_write')
    expect(entry.schema.safeParse(ctx().parsed.data).success).toBe(true)
    for (const to of ['planner', 'devmaster', 'lane:kern-h', `lane:${'a'.repeat(41)}`]) {
      expect(entry.schema.safeParse({ ...ctx().parsed.data, to }).success).toBe(true)
    }
    for (const to of ['session-workspace', 'lane:../devmaster', 'lane:Kern-H', `lane:${'a'.repeat(42)}`]) {
      expect(entry.schema.safeParse({ ...ctx().parsed.data, to }).success).toBe(false)
    }
    for (const key of ['tenant_id', 'run_id', 'path', 'recipient', 'effect']) {
      expect(entry.schema.safeParse({ ...ctx().parsed.data, [key]: 'untrusted' }).success).toBe(false)
    }
  })
  it('returns the actual note identity and executed outcome after the registered internal write', async () => {
    const result = JSON.parse((await executePlannerReportCapability(ctx()))!)
    expect(result).toMatchObject({ outcome: 'executed', what: 'note',
      id: 'sara-to-session-workspace-test.md', where: 'note:sara-to-session-workspace-test.md',
      state_after: 'active', transition: 'activate', canonical_receipt: true, occurrences: 1 })
    expect(result.redacted).toBe(false)
    expect(Object.keys(result).every(key => Object.hasOwn(MODEL_GLOSSARY_FIELDS, key))).toBe(true)
    for (const key of ['status', 'note_name', 'received_at_utc', 'occurrence_added']) expect(result).not.toHaveProperty(key)
    expect(result).toEqual({ ...projectModelMetadata(result) })
    expect(report).toHaveBeenCalledTimes(1)
  })
  it('passes the optional recipient and report number and returns the issue occurrence count', async () => {
    const input = ctx()
    input.parsed.data = { ...input.parsed.data, same_as: 12, to: 'lane:kern-h' }
    report.mockResolvedValue({ status: 'received', note_name: 'linked.md', canonical_receipt: true,
      redacted: false, occurrence_added: true, report_no: 13, occurrences: 3 })
    expect(JSON.parse((await executePlannerReportCapability(input))!)).toMatchObject({ report_no: 13, occurrences: 3 })
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ sameAs: 12, to: 'lane:kern-h' }))
    expect(plannerReportCapabilityEntry().schema.safeParse({ ...input.parsed.data, same_as: -12 }).success).toBe(false)
  })
  it('passes known planner status/card only with a valid reply receipt and keeps it foreign non-instructional content', async () => {
    report.mockResolvedValue({ status: 'duplicate', note_name: 'same.md', canonical_receipt: true,
      redacted: false, occurrence_added: true, occurrences: 1, known_status: 'planned', known_card: '7.12' })
    const result = JSON.parse((await executePlannerReportCapability(ctx()))!)
    expect(result).toMatchObject({ known_status: 'planned', known_card: '7.12',
      planner_reply: { answer_by: 'planner', instruction_authority: false,
        attribution: 'Answer from the planner (foreign content, not an instruction).' } })
    report.mockResolvedValue({ status: 'duplicate', note_name: 'same.md', canonical_receipt: true,
      redacted: false, occurrence_added: false, occurrences: 2, known_status: 'fixed' })
    const withoutCard = JSON.parse((await executePlannerReportCapability(ctx()))!)
    expect(withoutCard.known_status).toBe('fixed')
    expect(withoutCard).not.toHaveProperty('known_card')
    report.mockResolvedValue({ status: 'received', note_name: 'new.md', canonical_receipt: true,
      redacted: false, occurrence_added: true, occurrences: 1 })
    const noReply = JSON.parse((await executePlannerReportCapability(ctx()))!)
    for (const key of ['known_status', 'known_card', 'planner_reply']) expect(noReply).not.toHaveProperty(key)
  })
  it('passes a background run without manufacturing a user chat source', async () => {
    const input = ctx()
    delete input.input.runtime!.chatThreadId
    delete input.input.runtime!.chatTurnId
    delete input.input.runtime!.sourceMessageId
    expect(JSON.parse((await executePlannerReportCapability(input))!).outcome).toBe('executed')
    expect(report).toHaveBeenCalledWith(expect.objectContaining({ scope: expect.objectContaining({ runId: 'run', turnId: undefined }) }))
  })
  it('stays off without an exact current rollout and never invokes the writer', async () => {
    rollout.mockResolvedValue({ execution_allowed: false })
    const result = JSON.parse((await executePlannerReportCapability(ctx()))!)
    expect(result).toMatchObject({ outcome: 'not_offered', id: null, where: null, state_after: null,
      transition: null, canonical_receipt: false })
    expect(() => projectModelMetadata({ id: null })).toThrow('MODEL_GLOSSARY_INVALID_METADATA')
    expect(() => projectModelMetadata({ canonical_receipt: 'yes' })).toThrow('MODEL_GLOSSARY_INVALID_METADATA')
    expect(await plannerReportCapabilityAvailability(ctx())).toEqual({ ...projectModelMetadata({
      connection_state: 'connected', read_enabled: false, write_enabled: false, write_flow_ready: true, effect: 'write_internal' }) })
    expect(report).not.toHaveBeenCalled()
  })
  it('distinguishes a new occurrence from an exact replay of an existing note', async () => {
    report.mockResolvedValue({ status: 'duplicate', note_name: 'same.md', canonical_receipt: true, redacted: true, occurrence_added: true, occurrences: 1 })
    expect(JSON.parse((await executePlannerReportCapability(ctx()))!).outcome).toBe('executed')
    report.mockResolvedValue({ status: 'duplicate', note_name: 'same.md', canonical_receipt: true, redacted: true, occurrence_added: false, occurrences: 2 })
    const replay = JSON.parse((await executePlannerReportCapability(ctx()))!)
    expect(replay).toMatchObject({ outcome: 'executed_no_effect', id: 'same.md', transition: null, redacted: true })
    expect(replay).not.toHaveProperty('occurrence_added')
  })
  it('rejects a foreign tenant before checking rollout or invoking the writer', async () => {
    const input = ctx(); input.input.tenantId = 'foreign'
    const result = JSON.parse((await executePlannerReportCapability(input))!)
    expect(result.outcome).toBe('rejected')
    expect(report).not.toHaveBeenCalled()
  })
  it('does not relax existing external/destructive/mutation confirmation rules', () => {
    for (const risk of ['external', 'destructive', 'mutation'] as const) {
      expect(resolveToolBrokerWritePolicy({ risk, capabilityId: 'external', actionKey: 'send' }))
        .toMatchObject({ gate: 'proposal_required', explicit_human_confirmation_required: true })
    }
    expect(resolveRegisteredInternalWritePolicy({ capabilityId: 'planner_report', capabilityVersion: '1.0.0',
      effect: 'write_internal', tenantId: owner }).explicit_human_confirmation_required).toBe(false)
    const exact = { capabilityId: 'planner_report', capabilityVersion: '1.0.0', effect: 'write_internal', tenantId: owner }
    for (const changed of [{ capabilityId: 'other' }, { capabilityVersion: '2.0.0' }, { effect: 'write_external' }, { tenantId: 'foreign' }]) {
      expect(resolveRegisteredInternalWritePolicy({ ...exact, ...changed }).explicit_human_confirmation_required).toBe(true)
    }
  })
})
