import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import type { AtomicUnitCandidateRecord } from '../atomic-units/AtomicUnitStore'
import type { AtomicUnitCandidateV1 } from '../atomic-units/AtomicUnitTypes'
import { KyselyGovernedEmailAtomicUnitContextRepository } from './KyselyGovernedEmailAtomicUnitContextRepository'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const RUN_ID = '22222222-2222-4222-8222-222222222222'
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333'
const TERMINAL_OBJECT_REF_ID = '44444444-4444-4444-8444-444444444444'
const ENDED_AT = new Date('2026-08-14T12:34:56.789Z')
const OTHER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

interface Row {
  tenant_id: string
  attempt_id: string
  job_id: string | null
  terminal_status: string
  ended_at: Date
  run_ref_tenant_id: string
  run_object_type: string
  run_object_id: string
  run_deleted_at: Date | null
  run_no_ai_usage: boolean
  terminal_ref_tenant_id: string
  terminal_object_ref_id: string
  terminal_object_type: string
  terminal_object_id: string
  terminal_deleted_at: Date | null
  terminal_no_ai_usage: boolean
}

describe('governed email Atomic Unit terminal provenance', () => {
  it('resolves an exact successful candidate attempt into the canonical fence', async () => {
    const fake = database(row())
    const repository = new KyselyGovernedEmailAtomicUnitContextRepository(fake.kysely)

    await expect(repository.resolveTerminalProvenance(candidate())).resolves.toEqual({
      originRunId: RUN_ID,
      terminalArtifactId: TERMINAL_OBJECT_REF_ID,
      terminalSequence: 1,
      cancellationVersion: 0,
      ownershipEpoch: ENDED_AT.getTime(),
    })
  })

  it('re-resolves a persisted record and binds the physical terminal object ref', async () => {
    const repository = new KyselyGovernedEmailAtomicUnitContextRepository(database(row()).kysely)

    await expect(repository.readOriginFence(record())).resolves.toEqual({
      originRunId: RUN_ID,
      terminalArtifactId: TERMINAL_OBJECT_REF_ID,
      terminalSequence: 1,
      cancellationVersion: 0,
      ownershipEpoch: ENDED_AT.getTime(),
    })
    await expect(
      repository.readOriginFence(
        record({
          terminalArtifact: {
            objectRefId: OTHER_ID,
            objectType: 'tool_artifact',
            objectId: ATTEMPT_ID,
          },
        })
      )
    ).resolves.toBeUndefined()
  })

  it.each([
    ['missing attempt, outcome, or current refs', undefined],
    ['non-terminal attempt', row({ terminal_status: 'unknown' })],
    ['cancelled attempt', row({ terminal_status: 'cancelled' })],
    ['wrong attempt tenant', row({ tenant_id: OTHER_ID })],
    ['wrong provider job', row({ job_id: OTHER_ID })],
    ['cross-tenant run ref', row({ run_ref_tenant_id: OTHER_ID })],
    ['deleted run ref', row({ run_deleted_at: ENDED_AT })],
    ['no-AI terminal ref', row({ terminal_no_ai_usage: true })],
    ['wrong run ref identity', row({ run_object_id: OTHER_ID })],
    ['wrong terminal ref identity', row({ terminal_object_id: OTHER_ID })],
  ])('fails closed for %s', async (_name, terminalRow) => {
    const repository = new KyselyGovernedEmailAtomicUnitContextRepository(
      database(terminalRow).kysely
    )

    await expect(repository.resolveTerminalProvenance(candidate())).resolves.toBeUndefined()
  })

  it('rejects non-model, cross-tenant, non-tool and mismatched candidate provenance before querying', async () => {
    const fake = database(row())
    const repository = new KyselyGovernedEmailAtomicUnitContextRepository(fake.kysely)
    const base = candidate()
    const cases = [
      { ...base, origin: { ...base.origin, kind: 'deterministic' } },
      { ...base, origin_run: { ...base.origin_run!, tenant_id: OTHER_ID } },
      { ...base, origin_turn: { ...base.origin_turn!, object_type: 'email_message' } },
      { ...base, terminal_artifact: { ...base.terminal_artifact!, object_id: OTHER_ID } },
    ] as AtomicUnitCandidateV1[]

    for (const value of cases) {
      await expect(repository.resolveTerminalProvenance(value)).resolves.toBeUndefined()
    }
    expect(fake.selectFrom).not.toHaveBeenCalled()
  })
})

function row(overrides: Partial<Row> = {}): Row {
  return {
    tenant_id: TENANT_ID,
    attempt_id: ATTEMPT_ID,
    job_id: RUN_ID,
    terminal_status: 'succeeded',
    ended_at: ENDED_AT,
    run_ref_tenant_id: TENANT_ID,
    run_object_type: 'tool_artifact',
    run_object_id: RUN_ID,
    run_deleted_at: null,
    run_no_ai_usage: false,
    terminal_ref_tenant_id: TENANT_ID,
    terminal_object_ref_id: TERMINAL_OBJECT_REF_ID,
    terminal_object_type: 'tool_artifact',
    terminal_object_id: ATTEMPT_ID,
    terminal_deleted_at: null,
    terminal_no_ai_usage: false,
    ...overrides,
  }
}

function candidate(): AtomicUnitCandidateV1 {
  return {
    tenant_id: TENANT_ID,
    origin: { kind: 'model' },
    origin_run: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: RUN_ID },
    origin_turn: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: ATTEMPT_ID },
    terminal_artifact: {
      tenant_id: TENANT_ID,
      object_type: 'tool_artifact',
      object_id: ATTEMPT_ID,
    },
  } as AtomicUnitCandidateV1
}

function record(overrides: Partial<AtomicUnitCandidateRecord> = {}): AtomicUnitCandidateRecord {
  return {
    tenantId: TENANT_ID,
    extractorKind: 'model',
    originRunId: RUN_ID,
    originTurnId: ATTEMPT_ID,
    terminalArtifact: {
      objectRefId: TERMINAL_OBJECT_REF_ID,
      objectType: 'tool_artifact',
      objectId: ATTEMPT_ID,
    },
    ...overrides,
  } as AtomicUnitCandidateRecord
}

function database(terminalRow: Row | undefined): {
  kysely: Kysely<Database>
  selectFrom: ReturnType<typeof vi.fn>
} {
  const query = {
    innerJoin: vi.fn(),
    select: vi.fn(),
    where: vi.fn(),
    executeTakeFirst: vi.fn(async () => terminalRow),
  }
  query.innerJoin.mockReturnValue(query)
  query.select.mockReturnValue(query)
  query.where.mockReturnValue(query)
  const selectFrom = vi.fn().mockReturnValue(query)
  return {
    kysely: { selectFrom } as unknown as Kysely<Database>,
    selectFrom,
  }
}
