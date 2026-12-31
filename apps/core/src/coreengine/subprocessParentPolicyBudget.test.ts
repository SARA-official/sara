/**
 * Unit coverage for the two pure decisions inside the ACT-03 gate-1 loader that replaced the
 * hardcoded `null` in `loadSubprocessParentPolicyBudgetState`: the parent-authority derivation and
 * the governed budget-policy resolution. Both live in the normal unit suite on purpose — the
 * database-backed proof of the same seam sits in a suite no CI lane selects.
 *
 * What makes these cases load-bearing rather than self-satisfying:
 *
 *   - The dangerous failure here is WIDENING, not absence: a derivation that returned every
 *     registry tool regardless of source, or that let an `ai_policy` allowlist ADD a tool the
 *     parent's own surface never had, would hand a subprocess authority its parent does not hold.
 *     Each narrowing case therefore pairs the positive expectation with an explicit
 *     `not.toContain` on a tool that must not survive.
 *   - A constant return would satisfy any single-scope assertion, so the scope cases compare two
 *     different surfaces against each other rather than against a literal list copied out of
 *     `registry.ts` — a copied list is a second source of truth that drifts silently.
 *   - `write_scopes` is asserted empty on purpose. It is the one field with no governed source,
 *     and the assertion pins that as an intended fail-closed state rather than an oversight.
 */
import { describe, expect, it } from 'vitest'

import { getCanonicalAgentToolNamesForSource } from '../ai-employees/canonical/tools/registry'
import {
  deriveSubprocessParentAuthority,
  resolveSubprocessBudgetPolicy,
} from './subprocessPersistencePorts'

describe('deriveSubprocessParentAuthority', () => {
  it('uses the parent session own source surface, not one shared list for every source', () => {
    const task = deriveSubprocessParentAuthority({
      sourceScope: 'task',
      policyAllowedTools: null,
      policyDataScope: null,
    })
    const chat = deriveSubprocessParentAuthority({
      sourceScope: 'chat',
      policyAllowedTools: null,
      policyDataScope: null,
    })

    expect(task.allowed_tools).toEqual([...getCanonicalAgentToolNamesForSource('task')])
    expect(chat.allowed_tools).toEqual([...getCanonicalAgentToolNamesForSource('chat')])
    // The discriminator against a constant: the two surfaces genuinely differ in both directions.
    expect(task.allowed_tools).toContain('task_status_move')
    expect(chat.allowed_tools).not.toContain('task_status_move')
    expect(chat.allowed_tools).toContain('chat_message_create')
    expect(task.allowed_tools).not.toContain('chat_message_create')
    expect(chat.allowed_tools).toContain('evidence_research_start')
  })

  it('treats an empty ai_policy allowlist and an explicit wildcard as "not narrowed"', () => {
    const unnarrowed = getCanonicalAgentToolNamesForSource('task').map(String)

    expect(
      deriveSubprocessParentAuthority({
        sourceScope: 'task',
        policyAllowedTools: [],
        policyDataScope: null,
      }).allowed_tools
    ).toEqual(unnarrowed)
    expect(
      deriveSubprocessParentAuthority({
        sourceScope: 'task',
        policyAllowedTools: ['*'],
        policyDataScope: null,
      }).allowed_tools
    ).toEqual(unnarrowed)
  })

  it('narrows to the ai_policy allowlist and reports the removed tools as denied', () => {
    const authority = deriveSubprocessParentAuthority({
      sourceScope: 'task',
      policyAllowedTools: ['item_open_questions_read', 'task_lookup_one'],
      policyDataScope: null,
    })

    expect(authority.allowed_tools).toEqual(['item_open_questions_read', 'task_lookup_one'])
    expect(authority.denied_tools).toContain('task_status_move')
    expect(authority.denied_tools).not.toContain('item_open_questions_read')
    // allowed and denied together are exactly the parent surface: nothing is dropped silently.
    expect([...authority.allowed_tools, ...authority.denied_tools].sort()).toEqual(
      getCanonicalAgentToolNamesForSource('task').map(String).sort()
    )
  })

  it('never widens: an allowlisted tool outside the parent source surface is not granted', () => {
    const authority = deriveSubprocessParentAuthority({
      sourceScope: 'task',
      // `chat_message_create` is a chat-only tool and `not_a_tool` exists nowhere.
      policyAllowedTools: ['item_open_questions_read', 'chat_message_create', 'not_a_tool'],
      policyDataScope: null,
    })

    expect(authority.allowed_tools).toEqual(['item_open_questions_read'])
    expect(authority.allowed_tools).not.toContain('chat_message_create')
    expect(authority.allowed_tools).not.toContain('not_a_tool')
  })

  it('delegates only data families that actually carry ids, and never a write scope', () => {
    const authority = deriveSubprocessParentAuthority({
      sourceScope: 'task',
      policyAllowedTools: ['item_open_questions_read'],
      policyDataScope: {
        projects: ['11111111-1111-4111-8111-111111111111'],
        companies: [],
        contacts: ['22222222-2222-4222-8222-222222222222'],
      },
    })

    // `agent-policy.ts` canAccessData denies an empty family, so an empty family must not become a
    // delegable scope; the sort keeps the persisted snapshot stable across reads.
    expect(authority.data_scopes).toEqual(['contacts', 'projects'])
    expect(authority.data_scopes).not.toContain('companies')
    expect(authority.write_scopes).toEqual([])
  })

  it('reports no data scopes at all when the parent session has no policy row', () => {
    expect(
      deriveSubprocessParentAuthority({
        sourceScope: 'task',
        policyAllowedTools: null,
        policyDataScope: null,
      }).data_scopes
    ).toEqual([])
  })
})

describe('resolveSubprocessBudgetPolicy', () => {
  const tenantId = '33333333-3333-4333-8333-333333333333'
  const platform = { scope: 'platform' as const, tenant_id: null, enabled: true, label: 'platform' }
  const tenantRow = {
    scope: 'tenant' as const,
    tenant_id: tenantId,
    enabled: true,
    label: 'tenant',
  }

  it('uses the platform row when the tenant has none', () => {
    expect(resolveSubprocessBudgetPolicy([platform], tenantId)?.label).toBe('platform')
  })

  it('prefers the tenant row over the platform row, in either candidate order', () => {
    expect(resolveSubprocessBudgetPolicy([platform, tenantRow], tenantId)?.label).toBe('tenant')
    expect(resolveSubprocessBudgetPolicy([tenantRow, platform], tenantId)?.label).toBe('tenant')
  })

  it('stops spawns when the winning tenant row is disabled instead of falling back', () => {
    // The regression this case exists for: selecting only enabled rows made a disabled tenant row
    // fall through to the enabled platform default, so the per-tenant stop switch stopped nothing
    // and the spawn was authorized anyway.
    const disabled = { ...tenantRow, enabled: false }
    expect(resolveSubprocessBudgetPolicy([platform, disabled], tenantId)).toBeNull()
  })

  it('stops spawns when the platform row itself is disabled, and when there is no row at all', () => {
    expect(resolveSubprocessBudgetPolicy([{ ...platform, enabled: false }], tenantId)).toBeNull()
    expect(resolveSubprocessBudgetPolicy([], tenantId)).toBeNull()
  })

  it('never adopts another tenant row', () => {
    const otherTenant = { ...tenantRow, tenant_id: '44444444-4444-4444-8444-444444444444' }
    expect(resolveSubprocessBudgetPolicy([platform, otherTenant], tenantId)?.label).toBe('platform')
    expect(resolveSubprocessBudgetPolicy([otherTenant], tenantId)).toBeNull()
  })
})
