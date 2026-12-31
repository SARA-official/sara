import { describe, expect, it } from 'vitest'
import {
  SUBPROCESS_SPAWN_ACTION,
  SUBPROCESS_SPAWN_INTENT,
  SUBPROCESS_CANCEL_ACTION,
  SUBPROCESS_CANCEL_INTENT,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  evidenceResearchChildBindingSchema,
  spawnSubprocessRequestSchema,
  subprocessDelegationEnvelopeSchema,
} from './contracts'
import { SUBPROCESS_EXPECTED_OUTPUT_SCHEMA_MAX_JSON_BYTES } from './boundedJson'
import { ids, subprocessEnvelope } from './testFixtures'
import {
  validateCancelIntentActionCorrelation,
  validateSpawnIntentActionCorrelation,
} from './validation'

describe('same-employee subprocess envelope contract', () => {
  it('accepts exact owner identity, owner-only reporting, and full lineage', () => {
    const envelope = subprocessEnvelope()

    expect(subprocessDelegationEnvelopeSchema.parse(envelope)).toMatchObject({
      owner_employee_id: ids.owner,
      principal: { principal_type: 'agent', principal_id: ids.owner },
      reporting_target: { session_id: ids.parentSession },
      lineage: {
        root_session_id: ids.rootSession,
        parent_run_id: ids.parentRun,
        parent_step_id: ids.parentStep,
        parent_tool_call_id: 'tool-call-1',
        dispatch_id: ids.subprocess,
        subprocess_id: ids.subprocess,
      },
    })
  })

  it('rejects a fake child principal, non-owner reporting, and ambiguous dispatch identity', () => {
    const other = '20000000-0000-4000-8000-000000000001'

    expect(
      subprocessDelegationEnvelopeSchema.safeParse(
        subprocessEnvelope({ principal: { principal_type: 'agent', principal_id: other } })
      ).success
    ).toBe(false)
    expect(
      subprocessDelegationEnvelopeSchema.safeParse(
        subprocessEnvelope({
          reporting_target: { target_type: 'owner_parent_session', session_id: other },
        })
      ).success
    ).toBe(false)
    expect(
      subprocessDelegationEnvelopeSchema.safeParse(
        subprocessEnvelope({
          lineage: { ...subprocessEnvelope().lineage, subprocess_id: other },
        })
      ).success
    ).toBe(false)
  })

  it('rejects oversized expected-output schemas at both spawn request and envelope boundaries', () => {
    const oversizedSchema = {
      type: 'object',
      description: 'x'.repeat(SUBPROCESS_EXPECTED_OUTPUT_SCHEMA_MAX_JSON_BYTES),
    }
    const envelope = subprocessEnvelope({ expected_output_schema_json: oversizedSchema })
    expect(subprocessDelegationEnvelopeSchema.safeParse(envelope).success).toBe(false)
    expect(
      spawnSubprocessRequestSchema.safeParse({
        objective: envelope.objective,
        expected_output_schema_json: oversizedSchema,
        context_refs: envelope.context_refs,
        evidence_refs: envelope.evidence_refs,
        allowed_tools: envelope.authority.allowed_tools,
        denied_tools: envelope.authority.denied_tools,
        data_scopes: envelope.authority.data_scopes,
        write_scopes: envelope.authority.write_scopes,
        budget_requested: envelope.budget_reserved,
        deadline_at: envelope.deadline_at,
      }).success
    ).toBe(false)
  })

  it('keeps Evidence Research selector refs model-selectable but source-turn and graph refs server-owned', () => {
    const envelope = subprocessEnvelope()
    const request = {
      objective: envelope.objective,
      expected_output_schema_json: envelope.expected_output_schema_json,
      evidence_refs: envelope.evidence_refs,
      allowed_tools: envelope.authority.allowed_tools,
      denied_tools: envelope.authority.denied_tools,
      data_scopes: envelope.authority.data_scopes,
      write_scopes: envelope.authority.write_scopes,
      budget_requested: envelope.budget_reserved,
      deadline_at: envelope.deadline_at,
    }

    expect(
      spawnSubprocessRequestSchema.safeParse({
        ...request,
        context_refs: [EVIDENCE_RESEARCH_CHILD_SELECTOR_REF],
      }).success
    ).toBe(true)
    expect(
      spawnSubprocessRequestSchema.safeParse({
        ...request,
        context_refs: [{ ref_type: 'source_chat_turn', ref_id: ids.parentStep }],
      }).success
    ).toBe(false)
    expect(
      spawnSubprocessRequestSchema.safeParse({
        ...request,
        context_refs: [{ ref_type: 'capability_graph_snapshot', ref_id: ids.parentRun }],
      }).success
    ).toBe(false)
  })

  it('validates the exact server-owned Evidence Research child binding shape', () => {
    const binding = {
      schema: 'sara.evidence-research.child-binding.v1',
      tenant_id: ids.tenant,
      agent_id: ids.owner,
      dispatch_id: ids.subprocess,
      child_session_id: ids.childSession,
      child_run_id: ids.parentStep,
      parent_session_id: ids.parentSession,
      parent_run_id: ids.parentRun,
      source_chat_turn_id: ids.parentStep,
      requested_by_user_id: ids.owner,
      capability_graph_snapshot_id: '20000000-0000-4000-8000-000000000009',
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
      data_scopes: ['email:read'],
      budget_reserved: {
        input_tokens: 10,
        output_tokens: 20,
        tool_calls: 3,
        cost_micros: 40,
      },
      deadline_at: '2026-10-06T12:00:00.000Z',
    }

    expect(evidenceResearchChildBindingSchema.parse(binding)).toEqual(binding)
    expect(
      evidenceResearchChildBindingSchema.safeParse({ ...binding, dispatch_id: 'not-a-uuid' })
        .success
    ).toBe(false)
    expect(
      evidenceResearchChildBindingSchema.safeParse({ ...binding, capability_version: '1.0.0' })
        .success
    ).toBe(false)
    expect(
      evidenceResearchChildBindingSchema.safeParse({
        ...binding,
        budget_reserved: { ...binding.budget_reserved, input_tokens: -1 },
      }).success
    ).toBe(false)
  })

  it('requires intent, action, and immutable envelope correlation to match exactly', () => {
    const envelope = subprocessEnvelope()
    const intent = {
      intent: SUBPROCESS_SPAWN_INTENT,
      envelope,
      idempotencyKey: envelope.idempotency_key,
      correlationId: envelope.correlation_id,
    }
    const action = {
      type: SUBPROCESS_SPAWN_ACTION,
      envelope,
      idempotencyKey: envelope.idempotency_key,
      correlationId: envelope.correlation_id,
    }

    expect(() => validateSpawnIntentActionCorrelation({ intent, action })).not.toThrow()
    expect(() =>
      validateSpawnIntentActionCorrelation({
        intent,
        action: { ...action, correlationId: 'another-correlation' },
      })
    ).toThrow('SUBPROCESS_CORRELATION_MISMATCH')
    expect(() =>
      validateSpawnIntentActionCorrelation({
        intent,
        action: {
          ...action,
          envelope: { ...envelope, objective: 'Changed after intent validation.' },
        },
      })
    ).toThrow('action must preserve the exact immutable envelope')
  })

  it('preserves exact cancellation idempotency, correlation, owner, and OCC input', () => {
    const intent = {
      intent: SUBPROCESS_CANCEL_INTENT,
      tenantId: ids.tenant,
      ownerEmployeeId: ids.owner,
      subprocessId: ids.subprocess,
      reasonCode: 'owner_cancelled',
      expectedCancellationVersion: 2,
      idempotencyKey: 'cancel:subprocess:2',
      correlationId: 'parent-run:tool-call-2',
    }
    const action = {
      ...intent,
      intent: undefined,
      type: SUBPROCESS_CANCEL_ACTION,
    }

    expect(() => validateCancelIntentActionCorrelation({ intent, action })).not.toThrow()
    expect(() =>
      validateCancelIntentActionCorrelation({
        intent,
        action: { ...action, expectedCancellationVersion: 3 },
      })
    ).toThrow('cancel action must preserve the exact intent')
  })
})
