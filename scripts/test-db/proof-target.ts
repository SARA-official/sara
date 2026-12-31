/*
 * Target guard for the proof scripts in this directory (20.4, 24.1, 24.2).
 *
 * Accepted targets, nothing else:
 *   1. the isolated test database of `pnpm test-db run` (assertSafeIntegrationDatabase + server identity), or
 *   2. the long-lived Demo copy `sara-demo-copy` (127.0.0.1:55422/demo_copy) -- only with
 *      SARA_PROOF_DEMO_COPY=1 AND the marker table public.sara_demo_copy_marker, which the copy's restore
 *      script creates and the live Demo database does not have. Connect with TEST_DATABASE_URL.
 * `disposable` tells the caller whether it must clean up what it inserts.
 */
import pg from 'pg'
import {
  assertSafeIntegrationDatabase,
  verifyIntegrationDatabaseIdentity,
} from '../validation/integration-database'

export interface ProofTarget {
  url: string
  databaseName: string
  disposable: boolean
}

export async function resolveProofTarget(
  environment: NodeJS.ProcessEnv = process.env
): Promise<ProofTarget> {
  const env = { ...environment, SARA_INTEGRATION_TESTS: '1' }
  if (environment.SARA_PROOF_DEMO_COPY !== '1') {
    const target = assertSafeIntegrationDatabase(env)
    await verifyIntegrationDatabaseIdentity(target, env)
    return { ...target, disposable: true }
  }
  const raw = environment.TEST_DATABASE_URL
  if (!raw) throw new Error('TEST_DATABASE_URL is required')
  const parsed = new URL(raw)
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  if (
    !['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname) ||
    (parsed.port || '5432') !== '55422' ||
    databaseName !== 'demo_copy'
  ) {
    throw new Error('SARA_PROOF_DEMO_COPY=1 accepts only 127.0.0.1:55422/demo_copy')
  }
  const client = new pg.Client({ connectionString: raw, connectionTimeoutMillis: 5_000 })
  await client.connect()
  try {
    const marker = await client.query(
      `SELECT count(*)::int AS n FROM public.sara_demo_copy_marker WHERE singleton IS TRUE`
    )
    if (marker.rows[0]?.n !== 1) throw new Error('demo copy marker row missing')
  } catch (error) {
    throw new Error(
      `Not the Demo copy (marker table public.sara_demo_copy_marker): ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  } finally {
    await client.end().catch(() => undefined)
  }
  return { url: raw, databaseName, disposable: false }
}
