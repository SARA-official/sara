import { describe, expect, it } from 'vitest'

import {
  buildObjectWikiCompensationPlan,
  buildObjectWikiCompensatingRevision,
  compensationKindFor,
} from '../compensation/ObjectWikiCompensation'

const TENANT = '10000000-0000-4000-8000-000000000001'
const ACTOR = '10000000-0000-4000-8000-000000000002'
const OBJECT = '40000000-0000-4000-8000-000000000001'
const OBJECT_REF = '50000000-0000-4000-8000-000000000001'
const PROJECTION = '60000000-0000-4000-8000-000000000001'
const UNIT = '70000000-0000-4000-8000-000000000001'
const SOURCE_REVISION = '80000000-0000-4000-8000-000000000001'
const HEAD_HASH = 'ab'.repeat(32)
const UNIT_SET_HASH = 'cd'.repeat(32)

function source(action: 'confirm' | 'correct' | 'withdraw') {
  return {
    revision_id: SOURCE_REVISION,
    action,
    unit_id: UNIT,
    item_key: 'wi_0123456789abcdef01234567',
  } as const
}

describe('Object Wiki compensation planning', () => {
  it.each([
    ['confirm', 'revert_confirm'],
    ['correct', 'revert_correct'],
    ['withdraw', 'reinstate'],
  ] as const)('maps %s to the distinct compensation semantic %s', (action, expected) => {
    expect(compensationKindFor(action)).toBe(expected)
  })

  it('rejects compensation chains and an empty current head fence', () => {
    expect(() =>
      buildObjectWikiCompensationPlan({
        tenantId: TENANT,
        actorUserId: ACTOR,
        requestId: 'revert-1',
        sourceRevision: { ...source('confirm'), action: 'revert' },
        expectedHeadVersions: { [HEAD_HASH]: 2 },
      })
    ).toThrow('WIKI_COMPENSATION_CHAIN_NOT_ALLOWED')

    expect(() =>
      buildObjectWikiCompensationPlan({
        tenantId: TENANT,
        actorUserId: ACTOR,
        requestId: 'revert-2',
        sourceRevision: source('withdraw'),
        expectedHeadVersions: {},
      })
    ).toThrow('WIKI_COMPENSATION_HEAD_REQUIRED')
  })

  it('builds one deterministic immutable revert revision envelope with actor, tenant and CAS scope', () => {
    const input = {
      tenantId: TENANT,
      actorUserId: ACTOR,
      requestId: 'revert-withdraw-1',
      sourceRevision: source('withdraw'),
      objectType: 'contact' as const,
      objectId: OBJECT,
      objectRefId: OBJECT_REF,
      projectionId: PROJECTION,
      headVersion: 9,
      unitSetHash: UNIT_SET_HASH,
      expectedHeadVersions: { [HEAD_HASH]: 6 },
      unitHeadKeyHash: HEAD_HASH,
      unitHeadVersion: 6,
    }

    const first = buildObjectWikiCompensatingRevision(input)
    const retry = buildObjectWikiCompensatingRevision(input)

    expect(first).toEqual(retry)
    expect(first.revisionId).toBeTruthy()
    expect(first.editMode).toBe('revert')
    expect(first.revertsRevisionId).toBe(SOURCE_REVISION)
    expect(first.atomicUnitId).toBe(UNIT)
    expect(first.submitted.contentJson).toMatchObject({
      compensation: 'reinstate',
      source_revision_id: SOURCE_REVISION,
      source_action: 'withdraw',
      tenant_id: TENANT,
      actor_user_id: ACTOR,
      request_id: 'revert-withdraw-1',
      expected_head_versions: { [HEAD_HASH]: 6 },
    })
  })
})
