import type { Kysely } from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { KyselyEmailAtomicUnitProviderArtifactRepository } from './KyselyEmailAtomicUnitProviderArtifactRepository'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const JOB_ID = '22222222-2222-4222-8222-222222222222'
const ATTEMPT_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ENDED_AT = new Date('2026-08-14T12:34:56.789Z')

interface AttemptRow {
  tenant_id: string
  attempt_id: string
  job_id: string | null
  terminal_status: string
  ended_at: Date
}

interface ArtifactRow {
  id: string
  tenant_id: string
  workspace_id: string | null
  object_type: string
  object_id: string
  source_kind: string
  source_provider: string | null
  source_external_id: string | null
  source_account_id: string | null
  owner_user_id: string | null
  creator_user_id: string | null
  active_hat_id: string | null
  source_hash: string
  source_version: number
  visibility_scope: string
  privacy_flags: Record<string, unknown>
  no_ai_usage: boolean
  ai_enrichment_state: string
  deleted_at: Date | null
}

describe('KyselyEmailAtomicUnitProviderArtifactRepository', () => {
  it('atomically registers stable content-free run and terminal refs after exact success', async () => {
    const fake = new FakeDatabase(successfulAttempt())
    const repository = new KyselyEmailAtomicUnitProviderArtifactRepository(fake.kysely)

    const first = await repository.registerSuccessful(input())
    const firstIds = fake.artifacts.map((row) => row.id)
    const second = await repository.registerSuccessful(input())

    expect(first).toEqual({
      originRun: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: JOB_ID },
      originTurn: { tenant_id: TENANT_ID, object_type: 'tool_artifact', object_id: ATTEMPT_ID },
      terminalArtifact: {
        tenant_id: TENANT_ID,
        object_type: 'tool_artifact',
        object_id: ATTEMPT_ID,
      },
    })
    expect(second).toEqual(first)
    expect(fake.artifacts).toHaveLength(2)
    expect(fake.artifacts.map((row) => row.id)).toEqual(firstIds)
    expect(fake.artifacts.map((row) => row.source_hash)).toEqual([
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.stringMatching(/^[a-f0-9]{64}$/),
    ])
    expect(fake.artifacts[0]!.source_hash).not.toBe(fake.artifacts[1]!.source_hash)
    expect(fake.artifacts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          tenant_id: TENANT_ID,
          object_type: 'tool_artifact',
          object_id: JOB_ID,
          source_kind: 'system_created',
          source_provider: 'sara-ai-runtime',
          workspace_id: null,
          no_ai_usage: false,
          deleted_at: null,
          ai_enrichment_state: 'completed',
          privacy_flags: {
            schema: 'sara.email-atomic-unit-provider-artifact-privacy.v1',
            content_stored: false,
          },
        }),
      ])
    )
    expect(JSON.stringify(fake.artifacts)).not.toContain('prompt')
    expect(fake.transactionCalls).toBe(2)
  })

  it.each([
    ['missing attempt/outcome', undefined],
    ['nonterminal outcome', successfulAttempt({ terminal_status: 'unknown' })],
    ['cancelled outcome', successfulAttempt({ terminal_status: 'cancelled' })],
    ['wrong tenant', successfulAttempt({ tenant_id: OTHER_ID })],
    ['wrong job', successfulAttempt({ job_id: OTHER_ID })],
    ['invalid terminal clock', successfulAttempt({ ended_at: new Date(Number.NaN) })],
  ])('creates no refs for %s', async (_name, attempt) => {
    const fake = new FakeDatabase(attempt)
    const repository = new KyselyEmailAtomicUnitProviderArtifactRepository(fake.kysely)

    await expect(repository.registerSuccessful(input())).rejects.toMatchObject({
      code: 'EMAIL_ATOMIC_UNIT_PROVIDER_ATTEMPT_INELIGIBLE',
    })
    expect(fake.artifacts).toEqual([])
  })

  it.each([
    ['deleted', (row: ArtifactRow) => (row.deleted_at = ENDED_AT)],
    ['no-AI', (row: ArtifactRow) => (row.no_ai_usage = true)],
    ['wrong stable hash', (row: ArtifactRow) => (row.source_hash = 'f'.repeat(64))],
    ['wrong source owner', (row: ArtifactRow) => (row.source_provider = 'other-runtime')],
    ['mutated version', (row: ArtifactRow) => (row.source_version = 2)],
  ])(
    'fails closed and rolls back the other insert for a %s existing ref',
    async (_name, mutate) => {
      const fake = new FakeDatabase(successfulAttempt())
      const repository = new KyselyEmailAtomicUnitProviderArtifactRepository(fake.kysely)
      await repository.registerSuccessful(input())
      const run = fake.artifacts.find((row) => row.object_id === JOB_ID)!
      fake.artifacts = [run]
      mutate(run)

      await expect(repository.registerSuccessful(input())).rejects.toMatchObject({
        code: 'EMAIL_ATOMIC_UNIT_PROVIDER_ARTIFACT_CONFLICT',
      })
      expect(fake.artifacts).toEqual([run])
      expect(fake.artifacts.some((row) => row.object_id === ATTEMPT_ID)).toBe(false)
    }
  )

  it('rejects malformed or overlapping identities before opening a transaction', async () => {
    const fake = new FakeDatabase(successfulAttempt())
    const repository = new KyselyEmailAtomicUnitProviderArtifactRepository(fake.kysely)

    await expect(
      repository.registerSuccessful({ ...input(), attemptId: JOB_ID })
    ).rejects.toMatchObject({ code: 'EMAIL_ATOMIC_UNIT_PROVIDER_ARTIFACT_IDENTITY_INVALID' })
    await expect(
      repository.registerSuccessful({ ...input(), preparedJobId: 'not-a-uuid' })
    ).rejects.toMatchObject({ code: 'EMAIL_ATOMIC_UNIT_PROVIDER_ARTIFACT_IDENTITY_INVALID' })
    expect(fake.transactionCalls).toBe(0)
  })
})

function input() {
  return { tenantId: TENANT_ID, preparedJobId: JOB_ID, attemptId: ATTEMPT_ID }
}

function successfulAttempt(overrides: Partial<AttemptRow> = {}): AttemptRow {
  return {
    tenant_id: TENANT_ID,
    attempt_id: ATTEMPT_ID,
    job_id: JOB_ID,
    terminal_status: 'succeeded',
    ended_at: ENDED_AT,
    ...overrides,
  }
}

class FakeDatabase {
  artifacts: ArtifactRow[] = []
  transactionCalls = 0
  private nextRef = 1

  readonly kysely = {
    transaction: () => ({
      execute: async <T>(operation: (transaction: unknown) => Promise<T>) => {
        this.transactionCalls += 1
        const snapshot = structuredClone(this.artifacts)
        const nextRef = this.nextRef
        try {
          return await operation(this.transaction)
        } catch (error) {
          this.artifacts = snapshot
          this.nextRef = nextRef
          throw error
        }
      },
    }),
  } as unknown as Kysely<Database>

  private readonly transaction = {
    selectFrom: (table: string) => this.select(table),
    insertInto: (table: string) => this.insert(table),
  }

  constructor(private readonly attempt: AttemptRow | undefined) {}

  private select(table: string) {
    const query = {
      innerJoin: () => query,
      select: () => query,
      where: () => query,
      executeTakeFirst: async () =>
        table.startsWith('ai_provider_attempt') ? this.attempt : this.artifacts[0],
      execute: async () => (table === 'object_ref' ? this.artifacts : []),
    }
    return query
  }

  private insert(table: string) {
    if (table !== 'object_ref') throw new Error(`Unexpected insert table: ${table}`)
    let values: Array<Record<string, unknown>> = []
    const query = {
      values: (inputRows: Array<Record<string, unknown>>) => {
        values = inputRows
        return query
      },
      onConflict: (callback: (conflict: unknown) => unknown) => {
        const doNothing = () => undefined
        const columns = () => ({ doNothing })
        callback({ columns })
        return query
      },
      execute: async () => {
        for (const value of values) {
          const exists = this.artifacts.some(
            (row) =>
              row.tenant_id === value.tenant_id &&
              row.object_type === value.object_type &&
              row.object_id === value.object_id
          )
          if (exists) continue
          this.artifacts.push({
            ...(value as unknown as Omit<ArtifactRow, 'id'>),
            id: `00000000-0000-4000-8000-${String(this.nextRef++).padStart(12, '0')}`,
          })
        }
      },
    }
    return query
  }
}
