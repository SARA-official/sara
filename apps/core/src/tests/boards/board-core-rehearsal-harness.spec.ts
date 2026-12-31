import type { QueryResultRow } from 'pg'
import { describe, expect, it } from 'vitest'

import {
  BOARD_CORE_REHEARSAL_ENV_KEYS,
  BoardCoreRehearsalHarness,
  BoardCoreRehearsalHarnessError,
  type BoardCoreRehearsalPgClient,
  loadBoardCoreRehearsalConfig,
} from './board-core-rehearsal-harness'

const DATABASE_NAME = 'sara_board_rehearsal_unit_001'
const RUN_ID = 'board-core-unit-20260713-001'

function rehearsalEnvironment(): NodeJS.ProcessEnv {
  return {
    SARA_BOARD_REHEARSAL_RUN_ID: RUN_ID,
    SARA_BOARD_REHEARSAL_PROVISIONER_DATABASE_URL:
      'postgresql://provisioner:provision-secret@127.0.0.1:65432/postgres?sslmode=disable',
    SARA_BOARD_REHEARSAL_DATABASE_URL: `postgresql://migration_admin:admin-secret@localhost:65432/${DATABASE_NAME}?sslmode=disable`,
    SARA_BOARD_REHEARSAL_APP_DATABASE_URL: `postgresql://sara_app:app-secret@127.0.0.1:65432/${DATABASE_NAME}?application_name=rehearsal`,
  }
}

function capturedHarnessError(action: () => unknown): BoardCoreRehearsalHarnessError {
  try {
    action()
  } catch (error) {
    expect(error).toBeInstanceOf(BoardCoreRehearsalHarnessError)
    return error as BoardCoreRehearsalHarnessError
  }

  throw new Error('Expected BoardCoreRehearsalHarnessError')
}

interface FakeProvisionerClientOptions {
  databaseExists?: boolean
  provisionerDatabaseName?: string
  failDrop?: boolean
}

class FakeProvisionerClient implements BoardCoreRehearsalPgClient {
  readonly queries: Array<{ text: string; values?: unknown[] }> = []

  connected = false

  ended = false

  databaseExists: boolean

  private readonly provisionerDatabaseName: string

  private readonly failDrop: boolean

  constructor(options: FakeProvisionerClientOptions = {}) {
    this.databaseExists = options.databaseExists ?? false
    this.provisionerDatabaseName = options.provisionerDatabaseName ?? 'postgres'
    this.failDrop = options.failDrop ?? false
  }

  async connect(): Promise<void> {
    this.connected = true
  }

  async query<Row extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[]
  ): Promise<{ rows: Row[]; rowCount: number }> {
    this.queries.push({ text, values })
    const normalized = text.replace(/\s+/g, ' ').trim()

    if (normalized.includes('current_database()::text AS provisioner_database_name')) {
      return this.result<Row>([
        {
          provisioner_database_name: this.provisionerDatabaseName,
          server_version: '17.5 (Debian 17.5-1.pgdg120+1)',
          server_address: '127.0.0.1',
          server_port: 65432,
        },
      ])
    }

    if (normalized.startsWith('SELECT EXISTS')) {
      return this.result<Row>([{ exists: this.databaseExists }])
    }

    if (normalized.startsWith('CREATE DATABASE')) {
      this.databaseExists = true
      return this.result<Row>([])
    }

    if (normalized.includes('SELECT pg_terminate_backend(pid) AS terminated')) {
      return this.result<Row>([{ terminated: true }, { terminated: false }])
    }

    if (normalized.startsWith('DROP DATABASE')) {
      if (this.failDrop) throw new Error('unsafe internal failure: admin-secret')
      this.databaseExists = false
      return this.result<Row>([])
    }

    throw new Error(`Unexpected fake query: ${normalized}`)
  }

  async end(): Promise<void> {
    this.ended = true
  }

  private result<Row extends QueryResultRow>(
    rows: QueryResultRow[]
  ): {
    rows: Row[]
    rowCount: number
  } {
    return { rows: rows as Row[], rowCount: rows.length }
  }
}

function createHarness(client: FakeProvisionerClient) {
  const config = loadBoardCoreRehearsalConfig(rehearsalEnvironment())
  return new BoardCoreRehearsalHarness(config, {
    createProvisionerClient: () => client,
    now: () => new Date('2026-07-13T12:00:00.000Z'),
  })
}

describe('loadBoardCoreRehearsalConfig', () => {
  it.each(BOARD_CORE_REHEARSAL_ENV_KEYS)('requires dedicated variable %s', (key) => {
    const environment = rehearsalEnvironment()
    delete environment[key]

    const error = capturedHarnessError(() => loadBoardCoreRehearsalConfig(environment))
    expect(error.code).toBe('INVALID_ENVIRONMENT')
    expect(error.message).toContain(key)
  })

  it('normalizes loopback hosts, PostgreSQL schemes, default URL noise, and credentials', () => {
    const environment = rehearsalEnvironment()
    environment.DATABASE_URL =
      `postgres://another_user:another_password@localhost:65432/${DATABASE_NAME}` +
      '?connect_timeout=1'

    const error = capturedHarnessError(() => loadBoardCoreRehearsalConfig(environment))
    expect(error.code).toBe('UNSAFE_DATABASE_TARGET')
    expect(error.message).toContain('DATABASE_URL')
    expect(error.message).not.toContain('another_password')
  })

  it.each([
    'DATABASE_URL',
    'SARA_CORE_DATABASE_URL',
    'SARA_MIGRATION_DATABASE_URL',
    'ADMIN_DATABASE_URL',
    'SARA_TEST_ADMIN_DATABASE_URL',
  ])('rejects a rehearsal target matching fallback variable %s', (liveKey) => {
    const environment = rehearsalEnvironment()
    environment[liveKey] =
      `postgresql://live:live-secret@127.0.0.1:65432/${DATABASE_NAME}?sslmode=require`

    const error = capturedHarnessError(() => loadBoardCoreRehearsalConfig(environment))
    expect(error.code).toBe('UNSAFE_DATABASE_TARGET')
    expect(error.message).toContain(liveKey)
  })

  it('applies the fallback comparison to the provisioner maintenance database too', () => {
    const environment = rehearsalEnvironment()
    environment.ADMIN_DATABASE_URL =
      'postgres://live:live-secret@localhost:65432/postgres?application_name=runtime'

    const error = capturedHarnessError(() => loadBoardCoreRehearsalConfig(environment))
    expect(error.code).toBe('UNSAFE_DATABASE_TARGET')
    expect(error.message).toContain('ADMIN_DATABASE_URL')
  })

  it('fails closed when a populated fallback variable is malformed', () => {
    const environment = rehearsalEnvironment()
    environment.DATABASE_URL = 'not-a-postgresql-url'

    const error = capturedHarnessError(() => loadBoardCoreRehearsalConfig(environment))
    expect(error.code).toBe('INVALID_ENVIRONMENT')
    expect(error.message).toContain('DATABASE_URL')
  })

  it.each([
    {
      key: 'SARA_BOARD_REHEARSAL_DATABASE_URL',
      value: 'postgresql://admin:secret@localhost:65432/unsafe_target',
    },
    {
      key: 'SARA_BOARD_REHEARSAL_APP_DATABASE_URL',
      value: 'postgresql://sara_app:secret@localhost:65432/sara_board_rehearsal_different',
    },
    {
      key: 'SARA_BOARD_REHEARSAL_PROVISIONER_DATABASE_URL',
      value: 'postgresql://admin:secret@localhost:65433/postgres',
    },
    {
      key: 'SARA_BOARD_REHEARSAL_PROVISIONER_DATABASE_URL',
      value: `postgresql://admin:secret@localhost:65432/${DATABASE_NAME}`,
    },
    {
      key: 'SARA_BOARD_REHEARSAL_APP_DATABASE_URL',
      value: `postgresql://not_sara_app:secret@localhost:65432/${DATABASE_NAME}`,
    },
  ])('rejects unsafe target topology: $key', ({ key, value }) => {
    const environment = rehearsalEnvironment()
    environment[key] = value

    const error = capturedHarnessError(() => loadBoardCoreRehearsalConfig(environment))
    expect(error.code).toBe('UNSAFE_DATABASE_TARGET')
  })
})

describe('BoardCoreRehearsalHarness', () => {
  it('creates a fresh target, emits sanitized attestations, and proves teardown', async () => {
    const client = new FakeProvisionerClient()
    const harness = createHarness(client)
    let workCalled = false

    const result = await harness.run(async ({ config, manifest }) => {
      workCalled = true
      expect(config.migrationDatabaseUrl).toContain('admin-secret')
      expect(config.appDatabaseUrl).toContain('app-secret')
      expect(manifest.run_id).toBe(RUN_ID)
      expect(manifest.database_name).toBe(DATABASE_NAME)
      return { passed: true }
    })

    expect(workCalled).toBe(true)
    expect(result.value).toEqual({ passed: true })
    expect(result.manifest).toMatchObject({
      schema: 'sara.board.rehearsal-provisioner.v1',
      run_id: RUN_ID,
      database_name: DATABASE_NAME,
      provisioner_database_name: 'postgres',
      database_absent_before: true,
      database_created: true,
      created_at: '2026-07-13T12:00:00.000Z',
    })
    expect(result.manifest.cluster_fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(result.teardown).toMatchObject({
      schema: 'sara.board.rehearsal-teardown.v1',
      run_id: RUN_ID,
      database_name: DATABASE_NAME,
      cluster_fingerprint: result.manifest.cluster_fingerprint,
      terminated_session_count: 1,
      database_dropped: true,
      database_absence_verified: true,
      completed_at: '2026-07-13T12:00:00.000Z',
    })
    expect(client.connected).toBe(true)
    expect(client.ended).toBe(true)
    expect(client.databaseExists).toBe(false)

    const attestationJson = JSON.stringify({
      manifest: result.manifest,
      teardown: result.teardown,
    })
    for (const secret of ['provision-secret', 'admin-secret', 'app-secret', 'postgresql://']) {
      expect(attestationJson).not.toContain(secret)
    }

    const lifecycle = client.queries.map(({ text }) => text.replace(/\s+/g, ' ').trim())
    expect(lifecycle.findIndex((query) => query.startsWith('CREATE DATABASE'))).toBeGreaterThan(
      lifecycle.findIndex((query) => query.startsWith('SELECT EXISTS'))
    )
    expect(
      lifecycle.findIndex((query) => query.includes('SELECT pg_terminate_backend'))
    ).toBeLessThan(lifecycle.findIndex((query) => query.startsWith('DROP DATABASE')))
    expect(lifecycle.at(-1)).toMatch(/^SELECT EXISTS/)
  })

  it('drops and verifies the disposable database after work fails', async () => {
    const client = new FakeProvisionerClient()
    const harness = createHarness(client)
    const workError = new Error('rehearsal assertion failed')

    await expect(
      harness.run(async () => {
        throw workError
      })
    ).rejects.toBe(workError)

    expect(client.databaseExists).toBe(false)
    expect(client.ended).toBe(true)
    expect(client.queries.some(({ text }) => text.trim().startsWith('DROP DATABASE'))).toBe(true)
    expect(client.queries.at(-1)?.text).toContain('SELECT EXISTS')
  })

  it('never mutates or drops a target that already exists', async () => {
    const client = new FakeProvisionerClient({ databaseExists: true })
    const harness = createHarness(client)

    const rejection = harness.run(async () => 'unreachable')
    await expect(rejection).rejects.toMatchObject({ code: 'TARGET_ALREADY_EXISTS' })

    expect(client.ended).toBe(true)
    expect(client.databaseExists).toBe(true)
    expect(client.queries.some(({ text }) => text.trim().startsWith('CREATE DATABASE'))).toBe(false)
    expect(client.queries.some(({ text }) => text.trim().startsWith('DROP DATABASE'))).toBe(false)
  })

  it('refuses a provisioner whose current database differs from its URL', async () => {
    const client = new FakeProvisionerClient({ provisionerDatabaseName: 'template1' })
    const harness = createHarness(client)

    await expect(harness.run(async () => 'unreachable')).rejects.toMatchObject({
      code: 'PROVISIONER_MISMATCH',
    })
    expect(client.ended).toBe(true)
    expect(client.queries).toHaveLength(1)
  })

  it('turns teardown failure into sanitized failed evidence', async () => {
    const client = new FakeProvisionerClient({ failDrop: true })
    const harness = createHarness(client)

    const rejection = harness.run(async () => 'work-completed')
    await expect(rejection).rejects.toMatchObject({
      code: 'TEARDOWN_FAILED',
      details: {
        runId: RUN_ID,
        databaseName: DATABASE_NAME,
        workFailed: false,
      },
    })
    await expect(rejection).rejects.not.toThrow('admin-secret')
    expect(client.ended).toBe(true)
    expect(client.databaseExists).toBe(true)
  })
})
