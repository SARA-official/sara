import { describe, expect, it } from 'vitest'

import {
  assertTenantContextTestDatabaseEnvironment,
  requireDraftMigrationTestDatabaseUrl,
} from './tenant-context-test-database'

const SAFE_URL = 'postgresql://postgres:test-only@127.0.0.1:25432/sara_test_rehearsal_fixture'

function safeEnvironment() {
  return {
    integrationTests: '1',
    databaseIdentity: 'sara-local-postgres-test-v1',
    testDatabaseUrl: SAFE_URL,
    adminDatabaseUrl: SAFE_URL,
    runtimeDatabaseUrl: SAFE_URL,
  }
}

describe('tenant-context integration database boundary', () => {
  it('accepts only one exact isolated loopback test target', () => {
    expect(() => assertTenantContextTestDatabaseEnvironment(safeEnvironment())).not.toThrow()
  })

  it('accepts the canonical restricted runtime role on the same exact isolated target', () => {
    const runtime = new URL(SAFE_URL)
    runtime.searchParams.set('options', '-c role=sara_app')
    expect(() =>
      assertTenantContextTestDatabaseEnvironment({
        ...safeEnvironment(),
        runtimeDatabaseUrl: runtime.toString(),
      })
    ).not.toThrow()
  })

  it.each([
    '?options=-c%20role%3Dpostgres',
    '?options=-c%20role%3Dsara_app%20-c%20search_path%3Dpublic',
    '?options=-c%20role%3Dsara_app&options=-c%20role%3Dsara_app',
    '?options=-c%20role%3Dsara_app&application_name=unexpected',
    '?options=-c%20role%3Dsara_app%20',
  ])('refuses noncanonical runtime role or query options %s', (query) => {
    expect(() =>
      assertTenantContextTestDatabaseEnvironment({
        ...safeEnvironment(),
        runtimeDatabaseUrl: SAFE_URL + query,
      })
    ).toThrow(/one exact guarded database URL/u)
  })

  it.each([
    SAFE_URL.replace('test-only', 'different-password'),
    SAFE_URL.replace('postgres:', 'different-user:'),
    SAFE_URL.replace('rehearsal_fixture', 'rehearsal_other'),
    SAFE_URL.replace('25432', '25433'),
  ])('refuses target or credential drift even with the restricted role', (target) => {
    const runtime = new URL(target)
    runtime.searchParams.set('options', '-c role=sara_app')
    expect(() =>
      assertTenantContextTestDatabaseEnvironment({
        ...safeEnvironment(),
        runtimeDatabaseUrl: runtime.toString(),
      })
    ).toThrow(/one exact guarded database URL/u)
  })

  it('keeps admin and test URLs exactly equal when runtime uses the restricted role', () => {
    const runtime = new URL(SAFE_URL)
    runtime.searchParams.set('options', '-c role=sara_app')
    for (const key of ['testDatabaseUrl', 'adminDatabaseUrl'] as const) {
      expect(() =>
        assertTenantContextTestDatabaseEnvironment({
          ...safeEnvironment(),
          [key]: SAFE_URL + '?application_name=unexpected',
          runtimeDatabaseUrl: runtime.toString(),
        })
      ).toThrow(/one exact guarded database URL/u)
    }
  })

  it('requires explicit integration intent and the exact isolated server identity', () => {
    expect(() =>
      assertTenantContextTestDatabaseEnvironment({
        ...safeEnvironment(),
        integrationTests: undefined,
      })
    ).toThrow(/explicit integration-test runner/u)
    expect(() =>
      assertTenantContextTestDatabaseEnvironment({
        ...safeEnvironment(),
        databaseIdentity: 'shared-runtime',
      })
    ).toThrow(/isolated test-server identity/u)
  })

  it.each([
    'postgresql://postgres:test-only@127.0.0.1:54322/sara_test_rehearsal_fixture',
    'postgresql://postgres:test-only@db.example.test:25432/sara_test_rehearsal_fixture',
  ])('refuses remote or live PostgreSQL target %s', (runtimeDatabaseUrl) => {
    expect(() =>
      assertTenantContextTestDatabaseEnvironment({
        ...safeEnvironment(),
        testDatabaseUrl: runtimeDatabaseUrl,
        adminDatabaseUrl: runtimeDatabaseUrl,
        runtimeDatabaseUrl,
      })
    ).toThrow(/refuse remote or live PostgreSQL targets/u)
  })

  it('refuses a shared database name even on the isolated listener', () => {
    const sharedUrl = 'postgresql://postgres:test-only@127.0.0.1:25432/postgres'
    expect(() =>
      assertTenantContextTestDatabaseEnvironment({
        ...safeEnvironment(),
        testDatabaseUrl: sharedUrl,
        adminDatabaseUrl: sharedUrl,
        runtimeDatabaseUrl: sharedUrl,
      })
    ).toThrow(/isolated test database name/u)
  })

  it('refuses any divergence between test, admin, and captured runtime URLs', () => {
    expect(() =>
      assertTenantContextTestDatabaseEnvironment({
        ...safeEnvironment(),
        runtimeDatabaseUrl:
          'postgresql://postgres:test-only@127.0.0.1:25432/sara_test_rehearsal_other',
      })
    ).toThrow(/one exact guarded database URL/u)
  })
})

describe('P06/P07/P08 migration draft database boundary', () => {
  const draftEnvironment = {
    SARA_INTEGRATION_TESTS: '1',
    SARA_TEST_DATABASE_IDENTITY: 'sara-local-postgres-test-v1',
    TEST_DATABASE_URL: SAFE_URL,
    SARA_TEST_ADMIN_DATABASE_URL: SAFE_URL,
    SARA_TEST_DATABASE_NAME: 'sara_test_rehearsal_fixture',
  }

  it('accepts only the exact canonical isolated test identity and URL', () => {
    expect(requireDraftMigrationTestDatabaseUrl(draftEnvironment)).toBe(SAFE_URL)
    expect(() =>
      requireDraftMigrationTestDatabaseUrl({
        ...draftEnvironment,
        SARA_TEST_DATABASE_IDENTITY: 'lookalike-test-server',
      })
    ).toThrow(/canonical isolated test-server identity/u)
    expect(() =>
      requireDraftMigrationTestDatabaseUrl({
        ...draftEnvironment,
        TEST_DATABASE_URL: `${SAFE_URL}_other`,
      })
    ).toThrow(/one exact canonical isolated database URL/u)
    expect(() =>
      requireDraftMigrationTestDatabaseUrl({
        ...draftEnvironment,
        SARA_TEST_DATABASE_NAME: 'sara_test_rehearsal_other',
      })
    ).toThrow(/non-isolated or live PostgreSQL targets/u)
  })
})
