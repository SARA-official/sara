import { describe, expect, it } from 'vitest'
import {
  DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS,
  SUBPROCESS_HARD_DENIED_TOOLS,
  narrowSubprocessBudget,
  validateSubprocessPolicy,
  type ValidateSubprocessPolicyInput,
} from './policy'
import { budget, ids, subprocessEnvelope } from './testFixtures'

function policyInput(
  overrides: Partial<ValidateSubprocessPolicyInput> = {}
): ValidateSubprocessPolicyInput {
  return {
    envelope: subprocessEnvelope(),
    parentTenantId: ids.tenant,
    parentOwnerEmployeeId: ids.owner,
    parentSessionId: ids.parentSession,
    parentAuthority: {
      allowed_tools: ['connected_system_read', 'document_text_read'],
      denied_tools: [],
      data_scopes: ['object:read', 'asset:read'],
      write_scopes: ['task:comment'],
    },
    parentContextRefs: subprocessEnvelope().context_refs,
    parentEvidenceRefs: subprocessEnvelope().evidence_refs,
    parentPreReservationRemainingBudget: budget(100),
    activeSiblingReservedBudget: budget(20),
    activeSiblingCount: 1,
    ...overrides,
  }
}

describe('same-employee subprocess narrowing policy', () => {
  it('allows only explicit refs and authority subsets with default no-write scope', () => {
    expect(validateSubprocessPolicy(policyInput())).toEqual([])
    expect(subprocessEnvelope().authority.write_scopes).toEqual([])
  })

  it('hard-denies human, team, delegation, memory, nested-spawn, and direct-reply tools', () => {
    for (const tool of SUBPROCESS_HARD_DENIED_TOOLS) {
      const envelope = subprocessEnvelope({
        authority: {
          ...subprocessEnvelope().authority,
          allowed_tools: [tool],
        },
      })
      const violations = validateSubprocessPolicy(
        policyInput({
          envelope,
          parentAuthority: {
            ...policyInput().parentAuthority,
            allowed_tools: [tool],
          },
        })
      )

      expect(
        violations.map(({ code }) => code),
        tool
      ).toContain('SUBPROCESS_FORBIDDEN_TOOL')
    }
  })

  it('rejects widened tools, data, writes, or refs', () => {
    const envelope = subprocessEnvelope({
      authority: {
        allowed_tools: ['unknown_tool'],
        denied_tools: [],
        data_scopes: ['secret:read'],
        write_scopes: ['task:delete'],
      },
      context_refs: [{ ref_type: 'object_ref', ref_id: 'not-parent-visible' }],
    })
    const violations = validateSubprocessPolicy(policyInput({ envelope }))

    expect(violations.filter(({ code }) => code === 'SUBPROCESS_SCOPE_WIDENING')).toHaveLength(2)
    expect(violations.find(({ path }) => path === 'authority')?.permittedAuthority).toBeDefined()
    expect(
      violations.find(({ path }) => path === 'context_refs')?.permittedAuthority
    ).toBeUndefined()
  })

  it('returns only the parent-intersection authority after removing hard- and parent-denied tools', () => {
    const envelope = subprocessEnvelope({
      authority: {
        allowed_tools: [
          'connected_system_read',
          'parent_denied_tool',
          'person_question_ask',
          'not_parent_allowed',
        ],
        denied_tools: [],
        data_scopes: ['object:read', 'secret:read'],
        write_scopes: ['task:comment', 'task:delete'],
      },
    })
    const violations = validateSubprocessPolicy(
      policyInput({
        envelope,
        parentAuthority: {
          allowed_tools: ['connected_system_read', 'parent_denied_tool', 'person_question_ask'],
          denied_tools: ['parent_denied_tool'],
          data_scopes: ['object:read'],
          write_scopes: ['task:comment'],
        },
      })
    )

    expect(violations[0]).toMatchObject({
      code: 'SUBPROCESS_SCOPE_WIDENING',
      path: 'authority',
      permittedAuthority: {
        allowed_tools: ['connected_system_read'],
        data_scopes: ['object:read'],
        write_scopes: ['task:comment'],
      },
    })
  })

  it('enforces no nesting and a downward-only sibling limit capped at four', () => {
    const defaultLimit = validateSubprocessPolicy(
      policyInput({ activeSiblingCount: DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS })
    )
    const loweredLimit = validateSubprocessPolicy(
      policyInput({ activeSiblingCount: 2, maxActiveSiblings: 2 })
    )
    const attemptedRaisedLimit = validateSubprocessPolicy(
      policyInput({ activeSiblingCount: 4, maxActiveSiblings: 10 })
    )
    const nested = validateSubprocessPolicy(policyInput({ parentSubprocessId: ids.subprocess }))

    expect(defaultLimit.map(({ code }) => code)).toContain('SUBPROCESS_SIBLING_LIMIT_REACHED')
    expect(loweredLimit.map(({ code }) => code)).toContain('SUBPROCESS_SIBLING_LIMIT_REACHED')
    expect(attemptedRaisedLimit.map(({ code }) => code)).toContain(
      'SUBPROCESS_SIBLING_LIMIT_REACHED'
    )
    expect(nested.map(({ code }) => code)).toContain('SUBPROCESS_NESTING_FORBIDDEN')
  })

  it('narrows requested budget and rejects reservations beyond parent remaining capacity', () => {
    expect(
      narrowSubprocessBudget({
        requested: budget(100),
        policyCeiling: budget(60),
        parentUnreservedRemaining: budget(40),
      })
    ).toEqual(budget(40))

    const violations = validateSubprocessPolicy(
      policyInput({
        envelope: subprocessEnvelope({ budget_reserved: budget(81) }),
        parentPreReservationRemainingBudget: budget(100),
        activeSiblingReservedBudget: budget(20),
      })
    )
    expect(violations.map(({ code }) => code)).toContain('SUBPROCESS_BUDGET_EXCEEDED')
  })

  it('rejects an exhausted parent budget instead of narrowing the child reservation to zero', () => {
    // Siblings have already reserved every last unit of the parent's remaining budget, exactly
    // as `buildEnvelope` narrows a new request in `coreengine/subprocessAuthority.ts`: the
    // caller first narrows the requested budget down to what is actually left...
    const parentPreReservationRemainingBudget = budget(100)
    const activeSiblingReservedBudget = budget(100)
    const effectiveBudget = narrowSubprocessBudget({
      requested: budget(50),
      policyCeiling: budget(50),
      parentUnreservedRemaining: budget(0),
    })
    expect(effectiveBudget).toEqual(budget(0))

    // ...and only then hands the already-narrowed, all-zero reservation to policy validation.
    // Validating the zero reservation against the same (now-exhausted) parent state must still
    // reject the spawn: a budget that narrows down to nothing is an exhausted budget, not an
    // affordable one.
    const violations = validateSubprocessPolicy(
      policyInput({
        envelope: subprocessEnvelope({ budget_reserved: effectiveBudget }),
        parentPreReservationRemainingBudget,
        activeSiblingReservedBudget,
      })
    )

    expect(violations.map(({ code }) => code)).toContain('SUBPROCESS_BUDGET_EXCEEDED')
  })
})
