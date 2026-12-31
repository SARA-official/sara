import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { createTenantContextTestDb, createTestDb } from '../../../../tests/heartbeat/test-fixtures'
import {
  seedVariantBChatFixture,
  type SeededVariantBRule,
  type VariantBChatFixture,
} from '../../../../tests/ai-employees/canonical/variantBTestDbFixture'
import { loadChatMemoryContextData } from '../../sources/chat/chatMemoryContextBlock'
import { executeVariantBOnDemandRead, type VariantBSnapshot, type VariantBSnapshotObject } from './onDemandRead'
import { loadVariantBPrewarmSnapshot } from './prewarmLoader'

const visibleMarker = 'VARIANT_B_DB_RULE_VISIBLE: Antworte mit Quelle.'
const hiddenRuleMarkers: Record<Exclude<SeededVariantBRule['variant'], 'visible'>, string> = {
  s83: 'VARIANT_B_RULE_S83: darf nie im Snapshot erscheinen.',
  noai: 'VARIANT_B_RULE_NOAI: darf nie im Snapshot erscheinen.',
  deleted: 'VARIANT_B_RULE_DELETED: darf nie im Snapshot erscheinen.',
  trash: 'VARIANT_B_RULE_TRASH: darf nie im Snapshot erscheinen.',
  source: 'VARIANT_B_RULE_SOURCE: darf nie im Snapshot erscheinen.',
}

const admin = createTestDb()
const runtime = createTenantContextTestDb()
let fixture: VariantBChatFixture

function principal(fixtureValue: VariantBChatFixture, overrides: Partial<{ tenantId: string; userId: string }> = {}) {
  return {
    tenantId: overrides.tenantId ?? fixtureValue.tenantId,
    userId: overrides.userId ?? fixtureValue.userId,
    roles: ['sara'],
    owner: false,
  }
}

function runAs<T>(fixtureValue: VariantBChatFixture, work: () => T): T {
  return runWithDatabaseTenantContext({
    tenantId: fixtureValue.tenantId,
    userId: fixtureValue.userId,
    tenantRole: 'user',
    isPlatformAdmin: false,
  }, work)
}

beforeAll(async () => {
  fixture = await seedVariantBChatFixture(admin, {
    contextMode: 'legacy',
    rules: [
      { variant: 'visible', marker: visibleMarker },
      { variant: 's83', marker: hiddenRuleMarkers.s83 },
      { variant: 'noai', marker: hiddenRuleMarkers.noai },
      { variant: 'deleted', marker: hiddenRuleMarkers.deleted },
      { variant: 'trash', marker: hiddenRuleMarkers.trash },
      { variant: 'source', marker: hiddenRuleMarkers.source },
    ],
  })
})

afterAll(async () => {
  try {
    await runtime.destroy()
  } finally {
    await admin.destroy()
  }
})

async function diagnoseMemoryRead(): Promise<string> {
  return runAs(fixture, async () => {
    const loaded = await loadChatMemoryContextData(runtime as Kysely<Database>, {
      tenantId: fixture.tenantId,
      userId: fixture.userId,
      threadId: fixture.threadId,
      sessionId: fixture.sessionId,
      turnId: fixture.turnId,
    }, { message: fixture.question, questionPackage: false })
    const rules = loaded.rules
    if (rules.status === 'rejected') {
      const reason = rules.reason as { code?: unknown; name?: unknown; message?: unknown } | Error | undefined
      const code = reason && typeof reason === 'object' && 'code' in reason && reason.code
        ? ` code=${String(reason.code)}` : ''
      const detail = reason instanceof Error
        ? `${reason.name}: ${reason.message}`
        : JSON.stringify(reason)
      return `rules rejected:${code} ${detail}`
    }
    return `targetReadable=${String(loaded.targetReadable)} rules=${rules.status}`
  })
}

describe('Variant B prewarmLoader on isolated Schema V1 with canonical RLS barriers', () => {
  it('loads the canonical memory read with admission proof and serves only admitted rules', async () => {
    const visibleRule = fixture.rules.find(rule => rule.variant === 'visible')!
    let snapshot: VariantBSnapshot
    try {
      snapshot = await runAs(fixture, () => loadVariantBPrewarmSnapshot(runtime as Kysely<Database>, {
        tenantId: fixture.tenantId,
        userId: fixture.userId,
        threadId: fixture.threadId,
        sessionId: fixture.sessionId,
        turnId: fixture.turnId,
        messageId: fixture.messageId,
        question: fixture.question,
      }))
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error &&
          (error as { code?: string }).code === 'VARIANT_B_PREWARM_MEMORY_UNAVAILABLE') {
        throw new Error(`Variant B prewarm memory read failed without a visible reason (${await diagnoseMemoryRead()})`)
      }
      throw error
    }

    expect(snapshot.state).toBe('ready')
    expect(snapshot.admission).toMatchObject({
      reader: 'canonical_chat_memory_read',
      readerInput: {
        tenantId: fixture.tenantId,
        userId: fixture.userId,
        threadId: fixture.threadId,
        turnId: fixture.turnId,
        sessionId: fixture.sessionId,
      },
      revision: snapshot.revision,
    })
    expect(snapshot.admission?.barriers).toEqual(expect.arrayContaining([
      'rls_tenant', 's83', 'noai', 'visibility', 'source', 'deleted', 'trash', 'role',
    ]))
    const objects = snapshot.objects ?? []
    expect(objects.map(object => object.ref)).toEqual([visibleRule.unitId])
    expect(objects[0]).toMatchObject({ store: 'rule', tenantId: fixture.tenantId })
    expect(objects[0]?.body).toContain(visibleMarker)
    expect(JSON.stringify(objects)).not.toContain(hiddenRuleMarkers.s83)
    expect(JSON.stringify(objects)).not.toContain(hiddenRuleMarkers.noai)
    expect(JSON.stringify(objects)).not.toContain(hiddenRuleMarkers.deleted)
    expect(JSON.stringify(objects)).not.toContain(hiddenRuleMarkers.trash)
    expect(JSON.stringify(objects)).not.toContain(hiddenRuleMarkers.source)
    for (const rule of fixture.rules.filter(rule => rule.variant !== 'visible')) {
      expect(objects.some(object => object.ref === rule.unitId)).toBe(false)
    }

    const read = executeVariantBOnDemandRead({
      principal: principal(fixture),
      request: { kind: 'all', question: fixture.question, limit: 50 },
      snapshot,
    })
    expect(read.status).toBe('ready')
    expect(read.records.map(record => record.ref)).toEqual([visibleRule.unitId])
    expect(read.records[0]?.body).toContain(visibleMarker)
    expect(read.page.total).toBe(1)
    expect(read.coverage.withheld).toBe(0)
    expect(JSON.stringify(read)).not.toContain(hiddenRuleMarkers.s83)
    expect(JSON.stringify(read)).not.toContain(hiddenRuleMarkers.noai)
    expect(JSON.stringify(read)).not.toContain(hiddenRuleMarkers.deleted)
    expect(JSON.stringify(read)).not.toContain(hiddenRuleMarkers.trash)
    expect(JSON.stringify(read)).not.toContain(hiddenRuleMarkers.source)

    const foreign = executeVariantBOnDemandRead({
      principal: principal(fixture, { userId: randomUUID() }),
      request: { kind: 'all', question: fixture.question, limit: 50 },
      snapshot,
    })
    expect(foreign.status).toBe('ready')
    expect(foreign.records).toEqual([])
    expect(foreign.coverage.withheld).toBe(1)
    expect(foreign.coverage.byReason.visibility).toBe(1)
    expect(foreign.coverage.absenceClaimAllowed).toBe(false)

    const foreignTenant = executeVariantBOnDemandRead({
      principal: principal(fixture, { tenantId: randomUUID() }),
      request: { kind: 'all', question: fixture.question, limit: 50 },
      snapshot,
    })
    expect(foreignTenant.status).toBe('ready')
    expect(foreignTenant.records).toEqual([])
    expect(foreignTenant.coverage.withheld).toBe(1)
    expect(foreignTenant.coverage.byReason.tenant).toBe(1)

    const unproven = executeVariantBOnDemandRead({
      principal: principal(fixture),
      request: { kind: 'all', question: fixture.question, limit: 50 },
      snapshot: { ...snapshot, admission: undefined },
    })
    expect(unproven.status).toBe('ready')
    expect(unproven.records).toEqual([])
    expect(unproven.coverage.withheld).toBe(1)
    expect(unproven.coverage.byReason.visibility).toBe(1)
    expect(unproven.coverage.absenceClaimAllowed).toBe(false)

    const staleRevision = executeVariantBOnDemandRead({
      principal: principal(fixture),
      request: {
        kind: 'all',
        question: fixture.question,
        limit: 50,
        expectedRevision: 'rev-variant-b-stale-fixture',
      },
      snapshot,
    })
    expect(staleRevision.status).toBe('stale')
    expect(staleRevision.error).toMatchObject({ code: 'VARIANT_B_REVISION_STALE', visible: true })
    expect(staleRevision.records).toEqual([])
    expect(staleRevision.coverage.absenceClaimAllowed).toBe(false)

    // The canonical read already removed the five forbidden rows from the real snapshot above.
    // This second assertion keeps the on-demand barrier map fail-closed when a snapshot object
    // still carries one of those explicit barriers.
    const barrierCases: Array<[string, Partial<VariantBSnapshotObject>, string]> = [
      ['s83', { s83Hidden: true }, 's83'],
      ['noai', { noAiUsage: true }, 'noai'],
      ['deleted', { deletedAt: '2026-12-19T00:00:00.000Z' }, 'deleted'],
      ['trash', { trashState: 'trashed' }, 'trash'],
      ['source', { sourceState: 'inactive' }, 'source'],
    ]
    for (const [label, patch, reason] of barrierCases) {
      const flagged = executeVariantBOnDemandRead({
        principal: principal(fixture),
        request: { kind: 'all', question: fixture.question, limit: 50 },
        snapshot: {
          ...snapshot,
          objects: objects.map(object => ({ ...object, ...patch })),
        },
      })
      expect(flagged.status, label).toBe('ready')
      expect(flagged.records, label).toEqual([])
      expect(flagged.coverage.withheld, label).toBe(1)
      expect(flagged.coverage.byReason[reason], label).toBe(1)
      expect(flagged.coverage.absenceClaimAllowed, label).toBe(false)
    }
  })
})
