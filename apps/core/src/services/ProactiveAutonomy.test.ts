import { describe, expect, it } from 'vitest'
import { CANONICAL_ACTION_CLASSES, type CanonicalActionClass } from '../ai-employees/canonical/tools/metadata'
import { operationEffectFingerprint } from './uconnector/recordUtils'
import type { UconnectorOperationEffect, UconnectorResourceOperation } from './uconnector/types'
import { resolveProactiveAutonomy, type ProactiveAutonomyInput, type ProactiveAutonomyValue } from './ProactiveAutonomy'

const scope = { tenantId: 'tenant-test', userId: 'user-test', toolKey: 'fixture_tool' }
const savedAt = '2026-11-03T00:00:00Z'
const standards = { H1: 'self', H2: 'self', H3: 'self', H4: 'self', H5: 'self', H6: 'self', H7: 'self', H8: 'self' } as const
function input(action_class: CanonicalActionClass, value: ProactiveAutonomyValue = 'self'): ProactiveAutonomyInput {
  return { ...scope, args: {}, authorized: { ...scope, action_class, autonomy_saved_at: savedAt,
    autonomy: { [action_class]: value } }, recipientEvidence: { ...scope, existingThread: true,
    recipients: [{ knownContactId: 'contact-test' }] } }
}
function assessed(effects: UconnectorOperationEffect[]): UconnectorResourceOperation {
  const operation: UconnectorResourceOperation = { method: 'POST', path: '/records/{id}',
    operation_id: 'documentedOperation', summary: 'A documented operation',
    documentation: { source_url: 'https://example.invalid/docs', retrieved_at: savedAt, excerpt: 'Fixture documentation' } }
  return { ...operation, effect_assessment: { schema: 'sara.uconnector.operation_effect.v1', id: 'assessment-test',
    operation_fingerprint: operationEffectFingerprint(operation), effects, explanation: 'Fixture assessment',
    evidence_quotes: ['Fixture documentation'], source_url: 'https://example.invalid/docs', source_retrieved_at: savedAt,
    classified_at: savedAt, provider: 'fixture', model: 'fixture',
    authorization: { enabled: false, revision: 0, enabled_at: null, enabled_by: null } } }
}
function connector(effects?: UconnectorOperationEffect[]): ProactiveAutonomyInput {
  const value = input('H12', 'ask'), toolKey = 'uconnector_connection_action'
  return { ...value, toolKey, recipientEvidence: undefined,
    authorized: { ...value.authorized, toolKey,
      autonomy: { H1: 'self', H4: 'self', H11: 'self', H12: 'ask', H13: 'never' } },
    ...(effects ? { operationEvidence: { tenantId: scope.tenantId, userId: scope.userId, toolKey, operation: assessed(effects) } } : {}) }
}

describe('9.9 pure unwired autonomy resolver', () => {
  const cases = CANONICAL_ACTION_CLASSES.flatMap(action_class => (['self', 'ask', 'never'] as const)
    .map(value => ({ action_class, value, expected: value === 'self' ? 'allow' : value === 'ask' ? 'needs_approval' : 'deny' })))

  it.each(cases)('$action_class × $value resolves the saved user value', ({ action_class, value, expected }) => {
    expect(resolveProactiveAutonomy(input(action_class, value))).toMatchObject({
      decision: expected, action_class, source: 'user', reason: `user_${value}`,
    })
  })

  it('applies the stricter tenant ceiling and never raises an existing user restriction', () => {
    const allowed = input('H5')
    allowed.authorized.tenant_ceiling = { H5: 'ask' }
    expect(resolveProactiveAutonomy(allowed)).toMatchObject({ decision: 'needs_approval', source: 'tenant_ceiling' })
    allowed.authorized.tenant_ceiling.H5 = 'never'
    expect(resolveProactiveAutonomy(allowed)).toMatchObject({ decision: 'deny', source: 'tenant_ceiling' })
    const denied = input('H5', 'never')
    denied.authorized.tenant_ceiling = { H5: 'self' }
    expect(resolveProactiveAutonomy(denied)).toMatchObject({ decision: 'deny', source: 'user' })
  })

  it('uses the H1–H8 Standard only as injected unit fixture data; unsaved H9–H13 all ask', () => {
    for (const action_class of CANONICAL_ACTION_CLASSES) {
      const value = input(action_class)
      value.authorized.autonomy_saved_at = null
      value.authorized.unsaved_standard = standards
      expect(resolveProactiveAutonomy(value)).toMatchObject({ decision: Number(action_class.slice(1)) <= 8 ? 'allow' : 'needs_approval',
        action_class, source: 'not_yet_saved' })
    }
    const withoutStandard = input('H1')
    delete withoutStandard.authorized.autonomy_saved_at
    expect(resolveProactiveAutonomy(withoutStandard)).toMatchObject({ decision: 'needs_approval',
      source: 'not_yet_saved', reason: 'unsaved_standard_unavailable' })
  })

  it('retains tenant ceilings when the user matrix has never been saved', () => {
    for (const action_class of ['H9', 'H10', 'H12'] as const) {
      const value = input(action_class)
      value.authorized.autonomy_saved_at = null
      value.authorized.tenant_ceiling = { [action_class]: 'never' }
      expect(resolveProactiveAutonomy(value)).toMatchObject({ decision: 'deny', source: 'tenant_ceiling', action_class })
    }
  })

  it('uses H9 only for an existing thread with all actual recipients known; otherwise H10', () => {
    const known = input('H9')
    known.authorized.autonomy = { H9: 'self', H10: 'ask' }
    expect(resolveProactiveAutonomy(known)).toMatchObject({ action_class: 'H9', decision: 'allow' })
    for (const recipientEvidence of [undefined, { ...scope, existingThread: false, recipients: [{ knownContactId: 'contact' }] },
      { ...scope, existingThread: true, recipients: [] }, { ...scope, existingThread: true,
        recipients: [{ knownContactId: 'contact' }, { knownContactId: null }] }]) {
      expect(resolveProactiveAutonomy({ ...known, recipientEvidence, args: { existing_thread: true, all_recipients_known: true } }))
        .toMatchObject({ action_class: 'H10', decision: 'needs_approval' })
    }
  })

  it.each([
    ['read', 'H1'], ['create_draft', 'H4'], ['change', 'H11'], ['irreversible', 'H12'],
    ['send_to_third_parties', 'H12'], ['delete', 'H13'], ['unknown', 'H12'],
  ] as const)('maps the current documented connector effect %s to %s', (effect, action_class) => {
    expect(resolveProactiveAutonomy(connector([effect]))).toMatchObject({ action_class })
  })

  it('does not accept args.effect or a stale operation assessment as authority', () => {
    const unknown = connector()
    unknown.args = { effect: 'read', action_class: 'H1', autonomy: 'self', tenant_ceiling: {} }
    expect(resolveProactiveAutonomy(unknown)).toMatchObject({ action_class: 'H12', decision: 'needs_approval' })
    const stale = connector(['read'])
    stale.operationEvidence!.operation.path = '/different-operation'
    expect(resolveProactiveAutonomy(stale)).toMatchObject({ action_class: 'H12', decision: 'needs_approval' })
    expect(resolveProactiveAutonomy(connector(['read', 'change'])).action_class).toBe('H12')
  })

  it('keeps every effect of a mixed operation under the strictest effective class', () => {
    const value = connector(['change', 'delete', 'send_to_third_parties'])
    value.authorized.autonomy = { H11: 'self', H12: 'never', H13: 'self' }
    expect(resolveProactiveAutonomy(value)).toMatchObject({ decision: 'deny', action_class: 'H12', source: 'user' })
    value.authorized.tenant_ceiling = { H13: 'never' }
    expect(resolveProactiveAutonomy(value)).toMatchObject({ decision: 'deny', action_class: 'H13', source: 'tenant_ceiling' })
    value.operationEvidence!.operation = assessed(['send_to_third_parties', 'delete', 'change'])
    expect(resolveProactiveAutonomy(value)).toMatchObject({ decision: 'deny', action_class: 'H13', source: 'tenant_ceiling' })
  })

  it.each(['policy', 'recipients', 'operation'] as const)('rejects tenant/user-mismatched %s evidence', kind => {
    for (const field of ['tenantId', 'userId'] as const) {
      const value = kind === 'operation' ? connector(['change']) : input('H9')
      const evidence = kind === 'policy' ? value.authorized : kind === 'recipients' ? value.recipientEvidence! : value.operationEvidence!
      evidence[field] = 'someone-else'
      expect(() => resolveProactiveAutonomy(value)).toThrow('PROACTIVE_AUTONOMY_EVIDENCE_SCOPE_MISMATCH')
    }
  })

  it('fails visibly for invalid saved state or values and keeps missing saved classes explicit', () => {
    const missing = input('H5'); missing.authorized.autonomy = {}
    expect(resolveProactiveAutonomy(missing)).toMatchObject({ decision: 'needs_approval', reason: 'saved_class_value_unset' })
    const badDate = input('H5'); badDate.authorized.autonomy_saved_at = 'not-a-date'
    expect(() => resolveProactiveAutonomy(badDate)).toThrow('PROACTIVE_AUTONOMY_SAVED_STATE_INVALID')
    const badCeiling = input('H5'); badCeiling.authorized.tenant_ceiling = { H5: 'auto' as never }
    expect(() => resolveProactiveAutonomy(badCeiling)).toThrow('PROACTIVE_AUTONOMY_CEILING_INVALID')
  })

  it('is deterministic without mutating the authorized policy, operation or tool arguments', () => {
    const value = connector(['change', 'send_to_third_parties'])
    value.args = Object.freeze({ effect: 'read' })
    const before = JSON.stringify(value)
    expect(resolveProactiveAutonomy(value)).toEqual(resolveProactiveAutonomy(value))
    expect(JSON.stringify(value)).toBe(before)
  })
})
