import { describe, expect, it } from 'vitest'

import { ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS } from '../../services/atomic-units/policies/AtomicUnitAuthorityPolicy'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { AtomicUnitRepository, isPreferenceHeadRead, subjectPageLateralGroupKey, type SubjectPageRequest } from './atomicUnitPersistence'
import type {
  AtomicObjectRef,
  CurrentContextQuery,
  LinkedHeadScope,
} from '../../services/atomic-units/AtomicUnitStoreDomain'
import {
  atomicUnitSourceState,
  servedSourceState,
  sourceReadState,
  unavailableSourceMatchesIncomingOwner,
  type AtomicUnitSourceAddress,
  type SourcePolicySnapshot,
} from '../../services/atomic-units/AtomicUnitStoreDomain'

it('lets the planner sort the single-subject preference set without widening other query shapes', () => {
  const subject = { objectRefId: 'owner', objectType: 'user', objectId: 'actor' }
  const labelKeys = [...ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS].reverse()
  const scope = { subjects: [subject], labelKeys }
  expect(isPreferenceHeadRead(scope)).toBe(true)
  expect(isPreferenceHeadRead({ ...scope, subjects: [subject, subject] })).toBe(false)
  expect(isPreferenceHeadRead({ ...scope, scope: subject })).toBe(false)
  expect(isPreferenceHeadRead({ ...scope, labelKeys: undefined })).toBe(false)
  expect(isPreferenceHeadRead({ ...scope, labelKeys: [...labelKeys.slice(1), 'chat.stable_constraint'] })).toBe(false)
})

const source: AtomicUnitSourceAddress = {
  object: { objectRefId: 'ref', objectType: 'chat_message', objectId: 'message' },
  sourceVersion: '1',
  sourceHash: 'stored-hash',
  addressHash: 'address',
  role: 'derivation',
  policyVersion: 1,
  sensitivity: 'internal',
  observedAt: new Date('2026-11-30T12:00:00Z'),
  policySnapshot: {},
}

const living: SourcePolicySnapshot = {
  exists: true,
  visible: true,
  noAiUsage: false,
  deleted: false,
  sourceVersion: source.sourceVersion,
  sourceHash: source.sourceHash,
  policyVersion: source.policyVersion,
  sourceState: 'available',
}
const gone: SourcePolicySnapshot = {
  ...living,
  visible: false,
  sourceState: 'no_longer_available',
  ownerUserId: 'owner',
}

describe('stored assertion source state', () => {
  it('counts unique sources across derivations and evidence', () => {
    const states = new Map([
      ['first', sourceReadState(source, living)],
      ['second', sourceReadState(source, living)],
      ['third', sourceReadState(source, gone)],
    ])
    expect(atomicUnitSourceState(states)).toEqual({
      sourceState: 'active', sourcesAvailable: 2, sourcesTotal: 3,
    })
    for (const id of states.keys()) states.set(id, sourceReadState(source, gone))
    expect(atomicUnitSourceState(states)).toEqual({
      sourceState: 'inactive', sourcesAvailable: 0, sourcesTotal: 3,
    })
  })

  it('withholds no-AI, changed, and unknown sources in both stages', () => {
    for (const denied of [
      undefined,
      { ...living, noAiUsage: true },
      { ...living, sourceVersion: '2' },
      { ...gone, sourceHash: 'different-hash' },
    ]) {
      const state = sourceReadState(source, denied)
      expect(state).toBe('blocked')
      for (const other of [living, gone]) {
        expect(atomicUnitSourceState(new Map([
          ['denied', state], ['other', sourceReadState(source, other)],
        ])).sourceState).toBe('withheld')
      }
    }
    expect(atomicUnitSourceState(new Map()).sourceState).toBe('withheld')
  })

  it('requires an explicitly visible tombstone from legacy policy readers', () => {
    expect(sourceReadState(source, { ...living, sourceState: undefined, deleted: true }))
      .toBe('no_longer_available')
    expect(sourceReadState(source, { ...gone, sourceState: undefined, deleted: true }))
      .toBe('blocked')
    expect(sourceReadState(source, { ...living, sourceState: undefined, policyVersion: 2 }))
      .toBe('blocked')
  })

  it('matches an inactive duplicate only to a compatible new source owner and mailbox', () => {
    const own = { owner_user_id: 'owner', source_account_id: 'account' }
    const foreign = { owner_user_id: 'other', source_account_id: 'account' }
    const differentAccount = { ...own, source_account_id: 'other-account' }
    expect(unavailableSourceMatchesIncomingOwner('chat_message', gone, [own])).toBe(true)
    expect(unavailableSourceMatchesIncomingOwner('chat_message', gone, [foreign])).toBe(false)
    expect(unavailableSourceMatchesIncomingOwner('chat_message', { ...gone, ownerUserId: null }, [own])).toBe(false)
    const mail = { ...gone, sourceAccountId: 'account' }
    expect(unavailableSourceMatchesIncomingOwner('email_message', mail, [own])).toBe(true)
    expect(unavailableSourceMatchesIncomingOwner('email_message', mail, [foreign, differentAccount])).toBe(false)
  })

  it('uses the second stage on request or when automatic selection finds only inactive matches', () => {
    expect(servedSourceState('inactive', true, 0)).toBe('inactive')
    expect(servedSourceState('active', false, 1)).toBe('active')
    expect(servedSourceState('auto', false, 1)).toBe('inactive')
    expect(servedSourceState('auto', true, 1)).toBe('active')
    expect(servedSourceState('auto', false, 0)).toBe('active')
  })
})

function subjectRef(index: number): AtomicObjectRef {
  return {
    objectRefId: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    objectType: 'initiative',
    objectId: `initiative-${index}`,
  }
}

const noLinks: LinkedHeadScope = { unitIds: [], groupIds: [] }

function subjectRequest(
  query: Partial<CurrentContextQuery> = {},
  linkedScope: LinkedHeadScope = noLinks
): SubjectPageRequest {
  return {
    position: 0,
    linkedScope,
    query: {
      tenantId: '10000000-0000-4000-8000-000000000001',
      workspaceKey: 'main',
      subjects: [subjectRef(1)],
      limit: 25,
      ...query,
    },
  }
}

it('checks user instruction links and every contested member inside the ordered head page', async () => {
  const { db, queries } = createRecordingKysely(() => [])
  await db.transaction().execute(async trx => {
    const reader = new AtomicUnitRepository(trx as never, {
      readSourcePolicy: async () => undefined, readOriginFence: async () => undefined,
    })
    for (const labelKeys of [['chat.stable_constraint'], [...ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS]]) {
      const subject: AtomicObjectRef = { ...subjectRef(1), objectType: 'user' }
      const query = subjectRequest({ subjects: [subject], labelKeys, after: 'a'.repeat(64) }).query
      await reader.readCurrentContextPage(query)
      const heads = queries.filter(q => q.sql.includes('atomic_unit_head_page_v2'))
      expect(heads).toHaveLength(1)
      expect(queries.some(q => q.sql.includes('atomic_unit_head_links_v2'))).toBe(false)
      expect(heads[0]!.sql).toContain('object_link.unit_id = atomic_unit_head.current_unit_id')
      expect(heads[0]!.sql).toContain('linked_transition.contradiction_group_id = atomic_unit_head.contradiction_group_id')
      expect(heads[0]!.sql).toContain('object_link.unit_id = linked_transition.unit_id')
      expect(heads[0]!.sql.match(/linked_object.deleted_at IS NULL AND linked_object.no_ai_usage = false/g)).toHaveLength(2)
      expect(heads[0]!.parameters).toContainEqual(Buffer.from(query.after!, 'hex'))
      queries.length = 0
    }
  })
  await db.destroy()
})

it('shares exact agreement SQL without merging the targets of either arm or wake-quote reads', async () => {
  const { db, queries } = createRecordingKysely(() => [])
  const targets = [subjectRef(3).objectRefId, subjectRef(4).objectRefId]
  await db.transaction().execute(async trx => {
    const reader = new AtomicUnitRepository(trx as never, {
      readSourcePolicy: async () => undefined, readOriginFence: async () => undefined,
    })
    const read = (labelKeys?: string[]) => reader.readCurrentContextPages(targets.map((target, i) =>
      subjectRequest({ subjects: [subjectRef(i + 1)], exactUnitIds: [target], linkedScope: noLinks, labelKeys }).query))
    // A label-filtered read also switches the row policy to its point branch and back.
    const reads = () => queries.filter(query => !query.sql.includes('app.atomic_unit_visibility_mode'))
    await read(['chat.confirmed_decision'])
    expect(reads()).toHaveLength(1)
    expect(reads()[0]!.sql).toContain('UNION ALL')
    const bindings = reads()[0]!.parameters.filter(value => Array.isArray(value) && targets.includes(value[0]))
    expect(bindings).toEqual([[targets[0]], [targets[0]], [targets[1]], [targets[1]]])
    for (const labels of [undefined, [], ['chat.confirmed_decision', 'chat.source_fact']]) {
      queries.length = 0
      await read(labels)
      expect(reads()).toHaveLength(2)
      expect(reads().every(query => query.sql.includes('atomic_unit_head_page_v2'))).toBe(true)
    }
  })
  await db.destroy()
})

describe('lateral subject page read', () => {
  it('groups single-subject requests with one limit into one lateral statement', () => {
    const keys = new Set(Array.from({ length: 183 }, (_, index) =>
      subjectPageLateralGroupKey(subjectRequest({ subjects: [subjectRef(index)] }))))
    expect(keys.size).toBe(1)
    expect([...keys][0]).not.toBeNull()
  })

  it('keeps page limit, labels and exposure set in their own group', () => {
    const base = subjectPageLateralGroupKey(subjectRequest())
    expect(subjectPageLateralGroupKey(subjectRequest({ limit: 26 }))).not.toBe(base)
    expect(subjectPageLateralGroupKey(subjectRequest({ labelKeys: ['sara.chat_note'] })))
      .not.toBe(base)
    expect(subjectPageLateralGroupKey(subjectRequest({ labelKeys: ['sara.chat_note'] })))
      .toBe(subjectPageLateralGroupKey(subjectRequest({ labelKeys: ['sara.chat_note'] })))
    expect(subjectPageLateralGroupKey(subjectRequest({
      profileSelection: { profile: 'owner', exposureStates: ['active'], requiresEvidence: false },
    }))).not.toBe(base)
  })

  it('keeps linked scope, head filters, continuation and several subjects in their own arm', () => {
    const denied = [
      subjectRequest({}, { unitIds: ['unit'], groupIds: [] }),
      subjectRequest({}, { unitIds: [], groupIds: ['group'] }),
      subjectRequest({ after: 'a'.repeat(64) }),
      subjectRequest({ scope: subjectRef(2) }),
      subjectRequest({ exactUnitIds: [subjectRef(3).objectRefId] }),
      subjectRequest({
        profileSelection: {
          profile: 'owner', exposureStates: ['active'], requiresEvidence: false,
          updatedSince: new Date('2026-12-01T00:00:00Z'),
        },
      }),
      subjectRequest({ subjects: [subjectRef(1), subjectRef(2)] }),
    ]
    for (const request of denied) expect(subjectPageLateralGroupKey(request)).toBeNull()
  })
})
