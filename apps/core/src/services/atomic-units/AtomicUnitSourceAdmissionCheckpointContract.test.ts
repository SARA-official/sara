import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  CHAT_SOURCE_ADMISSION_POLICY_HASH,
  CHAT_SOURCE_ADMISSION_POLICY_REVISION,
  SEMANTIC_SOURCE_CONTROL_STATES,
  SEMANTIC_SOURCE_COVERAGE_STATES,
  SEMANTIC_SOURCE_POLICY_CHANGE_KINDS,
  SEMANTIC_SOURCE_PROVIDER_CURSOR_STATES,
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
} from './AtomicUnitSourceAdmissionCheckpointContract'

describe('Atomic Unit source-admission checkpoint contract', () => {
  it('pins the accepted explicit-chat admission identity without consulting new rules', () => {
    const canonicalPayload = JSON.stringify({
      schema: 'sara.semantic-source-admission-policy.v1',
      source_family_registry: 'atomic-unit-source-families.v1',
      source_family: 'chat',
      source_adapter: 'chat-terminal-turn.v1',
      policy: 'chat-explicit-user-only.v1',
    })

    expect(CHAT_SOURCE_ADMISSION_POLICY_REVISION).toBe('chat-explicit-user-only.v1')
    expect(CHAT_SOURCE_ADMISSION_POLICY_HASH).toBe(
      createHash('sha256').update(canonicalPayload).digest('hex')
    )
    expect(CHAT_SOURCE_ADMISSION_POLICY_HASH).toBe(
      '0674407106a63ef37d4711ddf1105e6af85dc2530b5892745fdcf34711e99985'
    )
  })

  it('freezes tenant scope and content-safe checkpoint state vocabularies', () => {
    expect(TENANT_WIDE_SEMANTIC_WORKSPACE_KEY).toBe('00000000-0000-0000-0000-000000000000')
    expect(SEMANTIC_SOURCE_COVERAGE_STATES).toContain('invalidating')
    expect(SEMANTIC_SOURCE_POLICY_CHANGE_KINDS).toEqual([
      'none',
      'contraction',
      'expansion',
      'profile_change',
    ])
    expect(SEMANTIC_SOURCE_CONTROL_STATES).toEqual(['active', 'paused', 'cancel_requested'])
    expect(SEMANTIC_SOURCE_PROVIDER_CURSOR_STATES).not.toContain('raw_cursor' as never)
  })
})
