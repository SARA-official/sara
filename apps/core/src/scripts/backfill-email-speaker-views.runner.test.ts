import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
const fake = vi.hoisted(() => ({ db: null as any, run: vi.fn(), readLoad: vi.fn() }))
vi.mock('../config/database', () => ({
  getDatabase: () => fake.db,
  suppressDatabaseQueryLog: vi.fn(),
}))
vi.mock('../config/runtimeEnvironment', () => ({
  getCapturedRuntimeEnvironmentIfPresent: () => 'demo',
}))
vi.mock('../services/DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (_: unknown, fn: () => unknown) => fn(),
}))
vi.mock('../services/TenantAccessService', () => ({
  TenantAccessService: class {
    async resolveTenantContextFresh() {
      return { tenantId: '00000000-0000-4000-8000-000000000001', tenantRole: 'user' }
    }
  },
}))
vi.mock('../services/MailboxReadAccess', () => ({ mailboxReadAccountPredicate: () => true }))
vi.mock('../services/EmailSpeakerViewBackfillService', () => ({
  EmailSpeakerViewBackfillService: class {
    applyBatch = fake.run
    measureBatch = fake.run
  },
}))
vi.mock('../services/EmailSpeakerSearchRefreshService', () => ({
  EmailSpeakerSearchRefreshService: class {
    applyBatch = fake.run
    measureBatch = fake.run
  },
}))
vi.mock('node:fs/promises', () => ({
  readFile: fake.readLoad,
  readdir: async () => [],
  stat: vi.fn(),
}))
import { runEmailSpeakerBackfillCli } from './backfill-email-speaker-views'

const accountA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const accountB = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const message = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
let output: string[]
beforeEach(() => {
  fake.run.mockReset()
  fake.readLoad.mockReset().mockResolvedValue('8.00 9.00 9.00 1/100 123')
  vi.stubEnv('DATABASE_URL', 'postgresql://synthetic@127.0.0.1:55322/postgres')
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: { sql: string }) => ({
        rows: query.sql.includes('current_database')
          ? [{ database: 'postgres' }]
          : [{ id: accountA }, { id: accountB }],
      }),
    }) as never
  fake.db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  output = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    output.push(String(chunk))
    return true
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

const result = (has_more = true) => ({
  status: 'complete',
  has_more,
  next_cursor: message,
  completed_sources: 25,
  persisted_sources: 25,
  unchanged_sources: 0,
})
describe('speaker backfill bounded CLI traversal (no database)', () => {
  it.each([false, true])(
    'stops after four batches and resumes at the last committed cursor (refresh=%s)',
    async (refresh) => {
      fake.run.mockResolvedValue(result())
      await runEmailSpeakerBackfillCli([
        '--apply',
        '--expected-database',
        '127.0.0.1:55322/postgres',
        '--pause-ms',
        '0',
        '--max-batches',
        '4',
        ...(refresh ? ['--refresh-search-vector'] : []),
      ])
      expect(fake.run).toHaveBeenCalledTimes(4)
      expect(fake.run.mock.calls[0][0]).toMatchObject({ sourceAccountId: accountA })
      expect(fake.run.mock.calls[0][1]).toMatchObject({ after: null, batchSize: 25 })
      expect(fake.run.mock.calls[3][1]).toMatchObject({ after: message, batchSize: 25 })
      const events = output.map((line) => JSON.parse(line))
      expect(events.at(-1)).toMatchObject({
        status: 'paused',
        reason: 'max_batches',
        batches: 4,
        has_more: true,
        next_cursor: `${accountA}:${message}`,
        completed_sources: 100,
      })
      expect(events.slice(0, 4).map((event) => event.batch_number)).toEqual([1, 2, 3, 4])
      expect(events[0]).toMatchObject({ load1_before: 8, load1_after: 8 })
      expect(events[0].batch_sources_per_second).toBeGreaterThan(0)
    }
  )

  it('keeps the next account cursor when the limit falls exactly on an account boundary', async () => {
    fake.run.mockResolvedValue(result(false))
    await runEmailSpeakerBackfillCli(['--pause-ms', '0', '--max-batches', '1'])
    expect(fake.run).toHaveBeenCalledTimes(1)
    expect(JSON.parse(output.at(-1)!)).toMatchObject({
      status: 'paused',
      has_more: true,
      next_cursor: `${accountB}:start`,
    })
  })

  it('reports complete rather than paused when the last allowed batch exhausts the final account', async () => {
    fake.run.mockResolvedValue(result(false))
    await runEmailSpeakerBackfillCli(['--pause-ms', '0', '--max-batches', '2'])
    expect(fake.run).toHaveBeenCalledTimes(2)
    expect(JSON.parse(output.at(-1)!)).toMatchObject({
      status: 'complete',
      has_more: false,
      next_cursor: null,
    })
  })

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'stops %s during the pre-batch guard without consuming the resume cursor',
    async (signal) => {
      fake.readLoad.mockImplementationOnce(async () => {
        process.emit(signal)
        return '9 9 9 1/100 123'
      })
      await runEmailSpeakerBackfillCli(['--after', `${accountA}:${message}`, '--pause-ms', '0'])
      expect(fake.run).not.toHaveBeenCalled()
      expect(JSON.parse(output.at(-1)!)).toMatchObject({
        status: 'stopped',
        reason: 'interrupted',
        batches: 0,
        next_cursor: `${accountA}:${message}`,
        has_more: true,
      })
    }
  )
})
