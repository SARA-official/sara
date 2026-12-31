/**
 * End-to-end proof of `sara.deployment-cli-result.v1` for `tenant:bootstrap`.
 *
 * The unit tests prove the mapping; only real processes against a real database
 * can prove what the contract promises a deployment agent: that a bootstrap
 * which did not finish no longer exits 0, that an idempotent re-run is
 * distinguishable from losing a name race, that a half-provisioned tenant is
 * resumable by operation id, and that stdout in `--json` mode is one parseable
 * line without the caller setting NODE_ENV.
 *
 * Measured limitation, not a defect of this contract: `tenant:bootstrap` cannot
 * reach `succeeded` against an isolated database at all. Its
 * `sara_prompt_defaults` step goes through `PromptService`, which uses the
 * Supabase PostgREST service client rather than the Kysely pool, so it fails
 * with "Supabase URL and Service Role Key are required for service client" and
 * the operation lands in `partial`. That failure is therefore used here as the
 * genuine partial case, and the `already_applied` case is proved against a
 * durable succeeded operation seeded into the isolated database.
 *
 * Runs only against an isolated `sara_test_*` database from `pnpm test-db run`.
 */

import { spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'

import { Pool } from 'pg'

const ACTOR_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const CLI = 'apps/core/src/scripts/bootstrap-tenant.ts'
const STEP_ORDER = [
  'tenant',
  'policy',
  'search_defaults',
  'standard_team',
  'runtime_profiles',
  'prepared_metadata',
  'sara_prompt_defaults',
  'invitation_activation',
  'complete',
] as const

interface CliRun {
  label: string
  status: number
  stdout: string
  stderr: string
  envelope: Record<string, any> | null
}

const temporaryRoot = mkdtempSync(`${tmpdir()}/sara-tenant-bootstrap-cli-`)
const keyRingPath = resolve(temporaryRoot, 'general-keyring.json')
const observations: Array<Record<string, unknown>> = []
const transcripts = new Map<string, CliRun>()

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function writeKeyRing(): void {
  writeFileSync(
    keyRingPath,
    `${JSON.stringify({
      active: 'proof-v1',
      keys: { 'proof-v1': `proof-active-${randomBytes(32).toString('hex')}` },
    })}\n`,
    { encoding: 'utf8', mode: 0o600 }
  )
}

function runCli(label: string, databaseUrl: string, args: string[]): CliRun {
  const outputPath = resolve(temporaryRoot, `${label}.json`)
  const childEnvironment = { ...process.env }
  delete childEnvironment.ENCRYPTION_KEY
  Object.assign(childEnvironment, {
    // Deliberately NOT production: the contract has to silence the Kysely query
    // logger on its own, or stdout is unparseable for every default invocation.
    NODE_ENV: 'development',
    DATABASE_URL: databaseUrl,
    GENERAL_ENCRYPTION_KEYRING_FILE: keyRingPath,
    SARA_INTEGRATION_TESTS: '1',
  })
  const child = spawnSync('pnpm', ['exec', 'tsx', CLI, ...args, '--output', outputPath], {
    cwd: process.cwd(),
    env: childEnvironment,
    encoding: 'utf8',
    timeout: 240_000,
  })
  if (child.error) throw child.error
  let envelope: Record<string, any> | null = null
  try {
    envelope = JSON.parse(readFileSync(outputPath, 'utf8'))
  } catch {
    envelope = null
  }
  const run: CliRun = {
    label,
    status: child.status ?? -1,
    stdout: child.stdout ?? '',
    stderr: child.stderr ?? '',
    envelope,
  }
  observations.push({
    case: label,
    exit_code: run.status,
    outcome: envelope?.outcome ?? null,
    error_code: envelope?.error?.code ?? null,
    stdout_lines: run.stdout ? run.stdout.trimEnd().split('\n').length : 0,
  })
  transcripts.set(label, run)
  return run
}

/** In --json mode stdout must be exactly one line and must parse. */
function assertParseableStdout(run: CliRun): Record<string, any> {
  const lines = run.stdout.trimEnd().split('\n').filter(Boolean)
  assert(lines.length === 1, `${run.label}: expected one stdout line, got ${lines.length}`)
  const parsed = JSON.parse(lines[0]) as Record<string, any>
  assert(
    parsed.schema === 'sara.deployment-cli-result.v1',
    `${run.label}: stdout envelope carries the wrong schema id`
  )
  assert(
    JSON.stringify(parsed) === JSON.stringify(run.envelope),
    `${run.label}: stdout envelope differs from the authoritative --output file`
  )
  return parsed
}

function assertNoPreviewToken(run: CliRun): void {
  const combined = `${run.stdout}\n${run.stderr}\n${JSON.stringify(run.envelope)}`
  assert(!/preview_token/u.test(combined), `${run.label}: preview_token reached command output`)
  assert(
    !/[A-Za-z0-9_-]{32,}\.[A-Za-z0-9_-]{32,}/u.test(combined),
    `${run.label}: a signed capability token shape reached command output`
  )
}

async function seedSucceededOperation(
  pool: Pool,
  input: { tenantName: string; ownerEmail: string; idempotencyKey: string }
): Promise<{ tenantId: string; operationId: string }> {
  const tenantId = randomUUID()
  await pool.query(
    "INSERT INTO public.tenant (id, name, status, settings) VALUES ($1::uuid, $2, 'active', '{}'::jsonb)",
    [tenantId, input.tenantName]
  )
  const steps = Object.fromEntries(
    STEP_ORDER.map((key) => [
      key,
      { status: 'succeeded', message: null, updated_at: new Date().toISOString() },
    ])
  )
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO public.tenant_bootstrap_operation (
       idempotency_key, request_hash, actor_user_id, reason, request_id,
       tenant_id, tenant_name, owner_email, owner_role, status, current_step,
       steps_json, completed_at
     ) VALUES (
       $1::uuid, $2, $3::uuid, $4, $5,
       $6::uuid, $7, $8, 'admin', 'succeeded', 'complete',
       $9::jsonb, NOW()
     ) RETURNING id`,
    [
      input.idempotencyKey,
      randomBytes(32).toString('hex'),
      ACTOR_ID,
      'seeded succeeded bootstrap for deployment CLI contract proof',
      'isolated-deployment-cli-contract-setup',
      tenantId,
      input.tenantName,
      input.ownerEmail,
      JSON.stringify(steps),
    ]
  )
  return { tenantId, operationId: inserted.rows[0].id }
}

async function main(): Promise<void> {
  if (process.env.SARA_INTEGRATION_TESTS !== '1') {
    throw new Error('tenant bootstrap CLI proof requires the isolated test-database lifecycle')
  }
  const databaseUrl = requiredEnvironment('TEST_DATABASE_URL')
  const parsed = new URL(databaseUrl)
  if (
    parsed.hostname !== '127.0.0.1' ||
    parsed.port !== '25432' ||
    !/^\/sara_test_(?:run|rehearsal)_[a-z0-9_]+$/u.test(parsed.pathname)
  ) {
    throw new Error('tenant bootstrap CLI proof refuses a non-isolated database URL')
  }

  writeKeyRing()
  const pool = new Pool({ connectionString: databaseUrl, max: 2 })
  const suffix = randomBytes(4).toString('hex')
  const ownerEmail = `owner-${suffix}@proof.example`
  const partialTenant = `SARA Proof Partial ${suffix}`
  const seededTenant = `SARA Proof Seeded ${suffix}`
  // tenant_bootstrap_operation.idempotency_key is a uuid column.
  const partialKey = randomUUID()
  const seededKey = randomUUID()

  const applyArgs = (name: string, key: string): string[] => [
    '--name',
    name,
    '--owner-email',
    ownerEmail,
    '--execute',
    '--actor-user-id',
    ACTOR_ID,
    '--reason',
    'isolated deployment CLI contract proof',
    '--idempotency-key',
    key,
    '--json',
  ]

  const tenantCount = async (name: string): Promise<string> =>
    (
      await pool.query<{ count: string }>(
        'SELECT COUNT(*)::text AS count FROM public.tenant WHERE name = $1',
        [name]
      )
    ).rows[0].count

  try {
    // ---- plan: succeeded, exit 0 ----------------------------------------
    const plan = runCli('plan', databaseUrl, [
      '--name',
      partialTenant,
      '--owner-email',
      ownerEmail,
      '--json',
    ])
    assert(plan.status === 0, `plan exited ${plan.status}, expected 0`)
    const planEnvelope = assertParseableStdout(plan)
    assert(planEnvelope.mode === 'plan', 'plan envelope is not mode=plan')
    assert(planEnvelope.outcome === 'succeeded', `plan outcome ${planEnvelope.outcome}`)
    assert(
      typeof planEnvelope.result.preview_hash === 'string',
      'plan result dropped preview_hash, which callers need to bind plan to apply'
    )
    assertNoPreviewToken(plan)

    // ---- apply that does not finish: partial, exit 5 ---------------------
    // This is the defect the contract exists for: before it, this exact run
    // printed the operation and exited 0.
    const partial = runCli('partial', databaseUrl, applyArgs(partialTenant, partialKey))
    assert(partial.status === 5, `partial exited ${partial.status}, expected 5`)
    const partialEnvelope = assertParseableStdout(partial)
    assert(partialEnvelope.outcome === 'partial', `partial outcome ${partialEnvelope.outcome}`)
    assert(partialEnvelope.error?.reconcile_required === true, 'partial did not demand reconcile')
    assert(partialEnvelope.error?.retryable === false, 'partial claimed to be retryable')
    assert(partialEnvelope.subject.id, 'partial envelope carries no tenant id')
    const operationId = partialEnvelope.result.operation_id as string
    assert(typeof operationId === 'string', 'partial envelope carries no resumable operation id')
    assert(
      partialEnvelope.steps.some((step: any) => step.status === 'failed'),
      'partial envelope names no failed step'
    )
    assertNoPreviewToken(partial)
    assert((await tenantCount(partialTenant)) === '1', 'the partial apply created no tenant')

    // ---- re-run with the same key: still the same operation, not a race --
    const replayPartial = runCli(
      'replay_partial',
      databaseUrl,
      applyArgs(partialTenant, partialKey)
    )
    assert(replayPartial.status === 5, `re-run exited ${replayPartial.status}, expected 5`)
    const replayEnvelope = assertParseableStdout(replayPartial)
    assert(
      replayEnvelope.error?.code !== 'TENANT_NAME_CONFLICT',
      're-run with the caller key was reported as a name race'
    )
    assert(
      replayEnvelope.result.operation_id === operationId,
      're-run resolved the caller key to a different operation'
    )
    assert((await tenantCount(partialTenant)) === '1', 'the re-run created a second tenant')

    // ---- a genuine name race with a different key: exit 2 ----------------
    const conflict = runCli('name_conflict', databaseUrl, applyArgs(partialTenant, randomUUID()))
    assert(conflict.status === 2, `name conflict exited ${conflict.status}, expected 2`)
    const conflictEnvelope = assertParseableStdout(conflict)
    assert(
      conflictEnvelope.error?.code === 'TENANT_NAME_CONFLICT',
      `name conflict reported ${conflictEnvelope.error?.code}`
    )

    // ---- resume by operation id reaches retry() -------------------------
    const beforeResume = await pool.query<{ updated_at: Date }>(
      'SELECT updated_at FROM public.tenant_bootstrap_operation WHERE id = $1::uuid',
      [operationId]
    )
    const resume = runCli('resume', databaseUrl, [
      '--operation-id',
      operationId,
      '--execute',
      '--actor-user-id',
      ACTOR_ID,
      '--reason',
      'resume isolated deployment CLI contract proof',
      '--json',
    ])
    // The same environment limitation still blocks the same step, so the resumed
    // operation is partial again - but reaching retry() at all is what
    // --operation-id had to prove, and it must not provision a second tenant.
    assert(resume.status === 5, `resume exited ${resume.status}, expected 5`)
    const resumeEnvelope = assertParseableStdout(resume)
    assert(
      resumeEnvelope.result.operation_id === operationId,
      'resume reported a different operation'
    )
    const afterResume = await pool.query<{ updated_at: Date }>(
      'SELECT updated_at FROM public.tenant_bootstrap_operation WHERE id = $1::uuid',
      [operationId]
    )
    assert(
      afterResume.rows[0].updated_at > beforeResume.rows[0].updated_at,
      'resume did not reach the service retry path'
    )
    assert((await tenantCount(partialTenant)) === '1', 'resume provisioned a second tenant')
    const retryEvents = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM public.tenant_bootstrap_operation_event
        WHERE operation_id = $1::uuid AND event_type = 'operation_retried'`,
      [operationId]
    )
    assert(retryEvents.rows[0].count === '1', 'resume recorded no operation_retried audit event')

    // ---- already applied: exit 0, and no second mutation ----------------
    const seeded = await seedSucceededOperation(pool, {
      tenantName: seededTenant,
      ownerEmail,
      idempotencyKey: seededKey,
    })
    const alreadyApplied = runCli(
      'already_applied',
      databaseUrl,
      applyArgs(seededTenant, seededKey)
    )
    assert(alreadyApplied.status === 0, `already applied exited ${alreadyApplied.status}`)
    const alreadyEnvelope = assertParseableStdout(alreadyApplied)
    assert(
      alreadyEnvelope.outcome === 'already_applied',
      `already applied outcome ${alreadyEnvelope.outcome}, expected already_applied`
    )
    assert(alreadyEnvelope.error === null, 'already_applied carried an error')
    assert(
      alreadyEnvelope.result.operation_id === seeded.operationId,
      'already_applied resolved to a different operation'
    )
    assert((await tenantCount(seededTenant)) === '1', 'already_applied provisioned a second tenant')

    const resumeApplied = runCli('resume_already_applied', databaseUrl, [
      '--operation-id',
      seeded.operationId,
      '--execute',
      '--actor-user-id',
      ACTOR_ID,
      '--reason',
      'resume a completed operation',
      '--json',
    ])
    assert(
      resumeApplied.status === 0,
      `resume of a completed operation exited ${resumeApplied.status}`
    )
    assert(
      assertParseableStdout(resumeApplied).outcome === 'already_applied',
      'resume of a completed operation did not report already_applied'
    )

    // ---- caller error: exit 3, no stack trace ---------------------------
    const callerError = runCli('caller_error', databaseUrl, ['--owner-email', ownerEmail, '--json'])
    assert(callerError.status === 3, `caller error exited ${callerError.status}, expected 3`)
    assert(
      assertParseableStdout(callerError).error?.code === 'INVALID_ARGUMENTS',
      'caller error reported an unexpected code'
    )
    assert(
      !/\.ts:\d+:\d+/u.test(callerError.stderr),
      'caller error still prints a Node stack trace with repository paths'
    )

    // ---- human output stays the default ---------------------------------
    const human = runCli('human_default', databaseUrl, [
      '--name',
      `SARA Proof Human ${suffix}`,
      '--owner-email',
      ownerEmail,
    ])
    assert(human.status === 0, `human plan exited ${human.status}, expected 0`)
    assert(
      human.stdout.includes('normalized_input'),
      'human-readable plan output is no longer on stdout by default'
    )
    assertNoPreviewToken(human)

    process.stdout.write(`${JSON.stringify({ proof: 'ok', cases: observations }, null, 2)}\n`)
  } finally {
    await pool.end()
    rmSync(temporaryRoot, { recursive: true, force: true })
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({ proof: 'failed', cases: observations }, null, 2)}\n`)
  // Diagnosing a contract failure needs the process transcript, not just the
  // assertion. The target is an isolated sara_test_* database by construction.
  const last = [...transcripts.values()].at(-1)
  if (last) {
    process.stderr.write(`--- ${last.label} stderr (last 3000 chars) ---\n`)
    process.stderr.write(`${last.stderr.slice(-3000)}\n`)
  }
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
