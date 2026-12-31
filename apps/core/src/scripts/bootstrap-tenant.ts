/**
 * `tenant:bootstrap` — provision a tenant from the command line.
 *
 * This command is the first adopter of `sara.deployment-cli-result.v1`
 * (`../deployment-cli/resultContract`). It is run both by a human operator and,
 * under the SaaS control plane, by an unattended agent, so it has to answer
 * three questions a pretty-printed blob never answered:
 *
 *  - Did it work? A failed bootstrap used to exit 0, because the service catches
 *    a step failure, persists `partial`/`failed` and *returns* the operation
 *    instead of throwing. The exit code is now derived from the operation state.
 *  - Has it already been done? Without a caller-supplied idempotency key a
 *    re-run minted a fresh one, could never reach the service's replay branch,
 *    and failed in `preview()` with TENANT_NAME_CONFLICT — the same code as
 *    "another operator took that name". `--idempotency-key` separates them.
 *  - What do I do about a half-provisioned tenant? Exit 5 plus the operation id,
 *    resumable through `--operation-id`, which reaches the service's existing
 *    `retry()` that was previously only callable over the admin HTTP route.
 *
 * Human output stays the default and moves to stderr under `--json`.
 */

import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'

import { closeDatabase, getDatabase, suppressDatabaseQueryLog } from '../config/database'
import {
  DEPLOYMENT_CLI_ERROR_CODES,
  DEPLOYMENT_CLI_EXIT_CODES,
  ERROR_CODE_PATTERN,
  buildDeploymentCliEnvelope,
  deploymentCliExitCode,
  formatDeploymentCliErrorLine,
  serializeDeploymentCliEnvelope,
  toDeploymentCliError,
  writeDeploymentCliEnvelopeFile,
  type DeploymentCliEnvelope,
  type DeploymentCliErrorDetail,
  type DeploymentCliMode,
  type DeploymentCliOutcome,
  type DeploymentCliStep,
} from '../deployment-cli/resultContract'
import { OperationError } from '../utils/errors'
import type {
  TenantBootstrapOperationView,
  TenantBootstrapRole,
} from '../services/TenantBootstrapService'

export const TENANT_BOOTSTRAP_COMMAND = 'tenant:bootstrap'
export const TENANT_BOOTSTRAP_COMMAND_VERSION = '1.0.0'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const DEMO_OWNER_TENANT_ID = '00000000-0000-4000-8000-000000000001'
const DEMO_OWNER_TENANT_NAME = 'Northstar Digital GmbH'
const DEMO_OWNER_TENANT_EMAIL = 'northstar-owner@demo.example'

export interface TenantBootstrapCliOptions {
  name: string | null
  ownerEmail: string | null
  ownerRole: TenantBootstrapRole
  execute: boolean
  actorUserId: string | null
  reason: string | null
  idempotencyKey: string | null
  operationId: string | null
  fixedDemoTenant: boolean
  json: boolean
  outputPath: string | null
  help: boolean
}

function callerError(message: string): OperationError {
  return new OperationError(message, DEPLOYMENT_CLI_ERROR_CODES.INVALID_ARGUMENTS, 400)
}

export function readOption(argv: string[], name: string): string | null {
  const prefix = `--${name}=`
  const inline = argv.find((item) => item.startsWith(prefix))
  if (inline) return inline.slice(prefix.length).trim() || null
  const index = argv.indexOf(`--${name}`)
  if (index < 0) return null
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) {
    throw callerError(`--${name} requires a value`)
  }
  return value.trim() || null
}

/**
 * Parse and validate the invocation.
 *
 * Everything rejected here is a caller error (exit 3) and is rejected before any
 * connection is opened, so a malformed invocation can never leave a partial
 * mutation behind.
 */
export function parseTenantBootstrapArgs(argv: string[]): TenantBootstrapCliOptions {
  const help = argv.includes('--help') || argv.includes('-h')
  const role = readOption(argv, 'owner-role') ?? 'admin'
  if (role !== 'admin') throw callerError('--owner-role must be admin')

  const name = readOption(argv, 'name')
  const ownerEmail = readOption(argv, 'owner-email')
  const execute = argv.includes('--execute')
  const actorUserId = readOption(argv, 'actor-user-id')
  const reason = readOption(argv, 'reason')
  const idempotencyKey = readOption(argv, 'idempotency-key')
  const operationId = readOption(argv, 'operation-id')
  const outputPath = readOption(argv, 'output')

  const options: TenantBootstrapCliOptions = {
    name,
    ownerEmail,
    ownerRole: role,
    execute,
    actorUserId,
    reason,
    idempotencyKey,
    operationId,
    fixedDemoTenant: argv.includes('--fixed-demo-tenant'),
    json: argv.includes('--json'),
    outputPath,
    help,
  }
  if (help) return options

  if (actorUserId && !UUID_PATTERN.test(actorUserId)) {
    throw callerError('--actor-user-id must be a UUID')
  }
  if (operationId && !UUID_PATTERN.test(operationId)) {
    throw callerError('--operation-id must be a UUID')
  }
  if (idempotencyKey && !UUID_PATTERN.test(idempotencyKey)) {
    // Measured, not assumed: tenant_bootstrap_operation.idempotency_key is a
    // `uuid` column, so anything else fails later as a raw driver error rather
    // than as a caller error the caller can act on.
    throw callerError('--idempotency-key must be a UUID')
  }
  if (operationId) {
    // Resuming is an apply. Requiring the same explicit flag as a fresh apply
    // keeps "this invocation mutates" a single readable property of the argv.
    if (!execute) throw callerError('--operation-id resumes an apply and requires --execute')
    if (idempotencyKey) {
      throw callerError('--operation-id resumes a recorded operation; --idempotency-key is unused')
    }
  } else if (!name || !ownerEmail) {
    throw callerError('--name and --owner-email are required')
  }
  if (options.fixedDemoTenant) {
    if (operationId) throw callerError('--fixed-demo-tenant does not support --operation-id resume')
    if (
      name !== DEMO_OWNER_TENANT_NAME ||
      ownerEmail?.toLowerCase() !== DEMO_OWNER_TENANT_EMAIL ||
      !idempotencyKey
    ) {
      throw callerError(
        '--fixed-demo-tenant requires the Northstar identity and --idempotency-key'
      )
    }
  }
  if (execute && (!actorUserId || !reason)) {
    throw callerError('--execute requires --actor-user-id and --reason')
  }
  return options
}

export function usage(): string {
  return [
    'Usage:',
    '  pnpm -C apps/core tenant:bootstrap -- --name "<tenant>" --owner-email "<email>"',
    '',
    'Dry-run (plan) is the default. Apply with:',
    '  --execute --actor-user-id <uuid> --reason "<audit reason>" [--idempotency-key <uuid>]',
    '  A repeated --idempotency-key reports already_applied at exit 0 instead of a name conflict.',
    '',
    'Resume a partially applied bootstrap:',
    '  --operation-id <uuid> --execute --actor-user-id <uuid> --reason "<audit reason>"',
    '',
    'Fixed isolated Demo owner bootstrap:',
    '  --fixed-demo-tenant --name "Northstar Digital GmbH" --owner-email northstar-owner@demo.example',
    '  --idempotency-key <uuid> --execute --actor-user-id <uuid> --reason "<audit reason>"',
    '',
    'Machine-readable output (sara.deployment-cli-result.v1):',
    '  --json            one envelope line on stdout, human output on stderr',
    '  --output <path>   write the envelope atomically to <path> (authoritative)',
    '',
    'Exit codes:',
    '  0 succeeded or already_applied (see outcome)   4 authorization/policy refusal, escalate',
    '  1 infrastructure failure (see error.retryable) 5 partial, resume with --operation-id',
    '  2 target-state error, never auto-retry         6 outcome unknown, reconcile',
    '  3 caller error, never retry                    130/143 interrupted/terminated',
  ].join('\n')
}

/**
 * The database system identifier, so a result can be bound to the deployment it
 * describes. Same source the governed migration runner uses. It is a best-effort
 * read: failing to identify the target must not fail the command that already
 * succeeded.
 */
async function readSystemIdentifier(): Promise<string> {
  try {
    const result = await sql<{ system_identifier: string }>`
      SELECT (pg_catalog.pg_control_system()).system_identifier::text AS system_identifier
    `.execute(getDatabase())
    return result.rows[0]?.system_identifier ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function operationSteps(operation: TenantBootstrapOperationView): DeploymentCliStep[] {
  return operation.steps.map((step) => ({
    key: step.key,
    status: step.status,
    message: step.message,
    updated_at: step.updated_at,
  }))
}

/**
 * The operation state, minus anything that is not a result.
 *
 * `invitation_available` is deliberately a boolean here: the invitation token
 * itself is claimed through a separate audited call and has no business in a
 * command result.
 */
function operationResult(operation: TenantBootstrapOperationView): Record<string, unknown> {
  return {
    operation_id: operation.id,
    operation_status: operation.status,
    current_step: operation.current_step,
    tenant: operation.tenant,
    owner_email: operation.owner_email,
    owner_role: operation.owner_role,
    invitation_available: operation.invitation_available,
    invitation_expires_at: operation.invitation_expires_at,
    invitation_claimed_at: operation.invitation_claimed_at,
    created_at: operation.created_at,
    updated_at: operation.updated_at,
    completed_at: operation.completed_at,
  }
}

export function assertFixedDemoTenantTargetEnvironment(env: NodeJS.ProcessEnv): void {
  if (env.SARA_RUNTIME_ENVIRONMENT !== 'demo') {
    throw new OperationError(
      'Fixed Demo tenant bootstrap requires SARA_RUNTIME_ENVIRONMENT=demo',
      'DEMO_TENANT_AUTHORITY_REQUIRED',
      403
    )
  }
  const configuredUrl = env.DATABASE_URL ?? ''
  const demoUrl = env.SARA_DEMO_DATABASE_URL ?? ''
  if (!configuredUrl || configuredUrl !== demoUrl) {
    throw new OperationError(
      'Fixed Demo tenant bootstrap requires the exact named Demo database target',
      'DEMO_TENANT_TARGET_MISMATCH',
      403
    )
  }
  let parsedUrl: URL
  try {
    parsedUrl = new URL(demoUrl)
  } catch {
    throw new OperationError(
      'Fixed Demo tenant bootstrap database URL is invalid',
      'DEMO_TENANT_TARGET_MISMATCH',
      403
    )
  }
  if (
    !['postgres:', 'postgresql:'].includes(parsedUrl.protocol) ||
    parsedUrl.hostname !== '127.0.0.1' ||
    parsedUrl.port !== '55322' ||
    parsedUrl.pathname !== '/postgres'
  ) {
    throw new OperationError(
      'Fixed Demo tenant bootstrap refuses a non-isolated database endpoint',
      'DEMO_TENANT_TARGET_MISMATCH',
      403
    )
  }
}

async function loadFixedDemoTenantEvidence(): Promise<{
  target: { host: string; port: number; database: string; database_oid: string; system_identifier: string }
}> {
  assertFixedDemoTenantTargetEnvironment(process.env)
  const measured = await sql<{
    database: string
    database_oid: string
    system_identifier: string
    schema_version_id: string
    baseline_package_sha256: string
    flyway_history_sha256: string
  }>`
    SELECT current_database() AS database,
           (SELECT oid::text FROM pg_catalog.pg_database WHERE datname = current_database()) AS database_oid,
           (pg_catalog.pg_control_system()).system_identifier::text AS system_identifier,
           schema_status.schema_epoch AS schema_version_id,
           schema_status.baseline_package_sha256,
           schema_status.flyway_history_sha256
      FROM public.sara_schema_v1_status() AS schema_status
  `.execute(getDatabase())
  const row = measured.rows[0]
  if (
    row?.database !== 'postgres' ||
    !row.database_oid ||
    !row.system_identifier ||
    !row.schema_version_id ||
    !row.baseline_package_sha256 ||
    !row.flyway_history_sha256
  ) {
    throw new OperationError(
      'Fixed Demo tenant bootstrap requires a measurable Schema V1 Demo database',
      'DEMO_TENANT_TARGET_MISMATCH',
      403
    )
  }
  return {
    target: {
      host: '127.0.0.1',
      port: 55322,
      database: row.database,
      database_oid: row.database_oid,
      system_identifier: row.system_identifier,
    },
  }
}

/**
 * Translate a persisted operation into contract outcome plus error.
 *
 * `preexisting` is what separates `already_applied` from `succeeded`: the caller
 * needs to know whether this invocation mutated anything, and exit 0 alone
 * cannot say.
 */
export function outcomeForOperation(
  operation: TenantBootstrapOperationView,
  preexisting: boolean
): { outcome: DeploymentCliOutcome; error: DeploymentCliErrorDetail | null } {
  if (operation.status === 'succeeded') {
    return { outcome: preexisting ? 'already_applied' : 'succeeded', error: null }
  }
  if (operation.status === 'running') {
    return {
      outcome: 'unknown',
      error: {
        code: DEPLOYMENT_CLI_ERROR_CODES.OUTCOME_UNKNOWN,
        message: 'bootstrap operation is still running; reconcile before acting on it',
        retryable: false,
        reconcile_required: true,
      },
    }
  }
  const failure = operation.error ?? {
    code: DEPLOYMENT_CLI_ERROR_CODES.DEPLOYMENT_CLI_FAILED,
    message: 'tenant bootstrap did not complete',
  }
  const code = ERROR_CODE_PATTERN.test(failure.code)
    ? failure.code
    : DEPLOYMENT_CLI_ERROR_CODES.DEPLOYMENT_CLI_FAILED
  if (operation.status === 'partial') {
    // A partially provisioned tenant exists. Re-running the command would try to
    // create the tenant again; the only safe move is resuming this operation.
    return {
      outcome: 'partial',
      error: {
        code,
        message: failure.message,
        retryable: false,
        reconcile_required: true,
      },
    }
  }
  return {
    outcome: 'failed',
    error: toDeploymentCliError(new OperationError(failure.message, code, 500)),
  }
}

interface EmitContext {
  json: boolean
  outputPath: string | null
  human: unknown
}

function emit(envelope: DeploymentCliEnvelope, context: EmitContext): number {
  if (context.outputPath) {
    writeDeploymentCliEnvelopeFile(context.outputPath, envelope)
  }
  const humanText = `${JSON.stringify(context.human, null, 2)}\n`
  if (context.json) {
    process.stderr.write(humanText)
    process.stdout.write(serializeDeploymentCliEnvelope(envelope))
  } else {
    process.stdout.write(humanText)
  }
  if (envelope.error) {
    process.stderr.write(formatDeploymentCliErrorLine(TENANT_BOOTSTRAP_COMMAND, envelope.error))
  }
  return deploymentCliExitCode(envelope)
}

async function run(options: TenantBootstrapCliOptions): Promise<number> {
  const startedAt = new Date().toISOString()
  const runId = randomUUID()
  const correlationId = `${TENANT_BOOTSTRAP_COMMAND}-cli:${runId}`
  const mode: DeploymentCliMode = options.execute ? 'apply' : 'plan'

  // Imported after --json has been honoured: TenantBootstrapService instantiates
  // the Kysely pool at module evaluation, and the query logger is fixed at that
  // point.
  const service = (await import('../services/TenantBootstrapService')).tenantBootstrapService
  const { runWithDatabaseTenantContext } = await import('../services/DatabaseTenantContext')
  const { normalizeTenantBootstrapName, normalizeTenantBootstrapOwnerEmail } =
    await import('../services/TenantBootstrapService')

  const demoAuthority = options.fixedDemoTenant ? await loadFixedDemoTenantEvidence() : null
  const systemIdentifier = demoAuthority?.target.system_identifier ?? (await readSystemIdentifier())

  const finish = (input: {
    outcome: DeploymentCliOutcome
    subjectId: string | null
    subjectName: string | null
    steps?: DeploymentCliStep[]
    result: Record<string, unknown>
    error: DeploymentCliErrorDetail | null
    idempotencyKey: string | null
    human: unknown
  }): number =>
    emit(
      buildDeploymentCliEnvelope({
        command: TENANT_BOOTSTRAP_COMMAND,
        commandVersion: TENANT_BOOTSTRAP_COMMAND_VERSION,
        mode,
        outcome: input.outcome,
        runId,
        idempotencyKey: input.idempotencyKey,
        correlationId,
        systemIdentifier,
        subject: { kind: 'tenant', id: input.subjectId, name: input.subjectName },
        steps: input.steps ?? [],
        result: input.result,
        error: input.error,
        startedAt,
        finishedAt: new Date().toISOString(),
      }),
      { json: options.json, outputPath: options.outputPath, human: input.human }
    )

  return runWithDatabaseTenantContext(
    {
      tenantId: null,
      userId: options.actorUserId,
      tenantRole: 'platform_admin',
      isPlatformAdmin: true,
    },
    async () => {
      if (options.operationId) {
        // Resume. Read first: retry() answers a completed operation with the
        // completed operation, and that is indistinguishable from "this call
        // finished it" unless the state is observed beforehand.
        const before = await service.getOperation(options.operationId!)
        if (before.status === 'succeeded' || before.status === 'running') {
          const { outcome, error } = outcomeForOperation(before, true)
          return finish({
            outcome,
            subjectId: before.tenant?.id ?? null,
            subjectName: before.tenant?.name ?? null,
            steps: operationSteps(before),
            result: operationResult(before),
            error,
            idempotencyKey: null,
            human: before,
          })
        }
        const resumed = await service.retry({
          operationId: options.operationId!,
          actorId: options.actorUserId!,
          reason: options.reason!,
          requestId: correlationId,
        })
        const { outcome, error } = outcomeForOperation(resumed, false)
        return finish({
          outcome,
          subjectId: resumed.tenant?.id ?? null,
          subjectName: resumed.tenant?.name ?? null,
          steps: operationSteps(resumed),
          result: operationResult(resumed),
          error,
          idempotencyKey: null,
          human: resumed,
        })
      }

      const requestedName = normalizeTenantBootstrapName(options.name!)
      const requestedEmail = normalizeTenantBootstrapOwnerEmail(options.ownerEmail!)

      if (options.execute && options.idempotencyKey) {
        // Resolve the key before previewing. preview() refuses an existing
        // tenant name with TENANT_NAME_CONFLICT, so without this lookup a
        // genuine re-run can never report already_applied.
        const existing = await service.findOperationByIdempotencyKey(options.idempotencyKey)
        if (existing) {
          if (
            existing.tenant_name !== requestedName ||
            existing.operation.owner_email !== requestedEmail ||
            (options.fixedDemoTenant && existing.operation.tenant?.id !== DEMO_OWNER_TENANT_ID)
          ) {
            throw new OperationError(
              'Idempotency key was already used for another request',
              DEPLOYMENT_CLI_ERROR_CODES.IDEMPOTENCY_CONFLICT,
              409
            )
          }
          const { outcome, error } = outcomeForOperation(existing.operation, true)
          return finish({
            outcome,
            subjectId: existing.operation.tenant?.id ?? null,
            subjectName: existing.operation.tenant?.name ?? existing.tenant_name,
            steps: operationSteps(existing.operation),
            result: operationResult(existing.operation),
            error,
            idempotencyKey: options.idempotencyKey,
            human: existing.operation,
          })
        }
      }

      const preview = await service.preview({
        name: requestedName,
        ownerEmail: requestedEmail,
        ...(options.fixedDemoTenant ? { demoTenantId: DEMO_OWNER_TENANT_ID } : {}),
      })
      // preview_token is an HMAC-signed, TTL-bounded capability accepted by
      // execute(). It is held in this process only and never published: keeping
      // preview_hash is enough for a caller to bind a plan to its apply.
      const { preview_token: previewToken, ...publishablePreview } = preview

      if (!options.execute) {
        return finish({
          outcome: 'succeeded',
          subjectId: null,
          subjectName: preview.normalized_input.name,
          result: publishablePreview as unknown as Record<string, unknown>,
          error: null,
          idempotencyKey: options.idempotencyKey,
          human: publishablePreview,
        })
      }

      const idempotencyKey = options.idempotencyKey ?? randomUUID()
      const operation = await service.execute({
        previewToken,
        previewHash: preview.preview_hash,
        idempotencyKey,
        actorId: options.actorUserId!,
        reason: options.reason!,
        requestId: correlationId,
        confirmedName: preview.normalized_input.name,
      })
      const { outcome, error } = outcomeForOperation(operation, false)
      return finish({
        outcome,
        subjectId: operation.tenant?.id ?? null,
        subjectName: operation.tenant?.name ?? preview.normalized_input.name,
        steps: operationSteps(operation),
        result: operationResult(operation),
        error,
        idempotencyKey,
        human: operation,
      })
    }
  )
}

/**
 * Read `--output` without validating anything else.
 *
 * The authoritative copy has to be written even when the invocation is the
 * thing that is wrong: a caller that reads only the file would otherwise see
 * nothing at all for a caller error, which is indistinguishable from a command
 * that never ran.
 */
function outputPathFromArgv(argv: string[]): string | null {
  try {
    return readOption(argv, 'output')
  } catch {
    return null
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  // Read before parsing: a caller error must still be reported in the format the
  // caller asked for, and the query logger has to be silenced before the pool is
  // created either way.
  const wantsJson = argv.includes('--json')
  const requestedOutputPath = outputPathFromArgv(argv)
  if (wantsJson) suppressDatabaseQueryLog()

  let options: TenantBootstrapCliOptions | null = null
  try {
    options = parseTenantBootstrapArgs(argv)
    if (options.help) {
      process.stdout.write(`${usage()}\n`)
      return 0
    }
    return await run(options)
  } catch (error) {
    const detail = toDeploymentCliError(error)
    const outcome: DeploymentCliOutcome =
      detail.code === DEPLOYMENT_CLI_ERROR_CODES.DATABASE_CONNECTION_LOST
        ? 'unknown'
        : detail.code === DEPLOYMENT_CLI_ERROR_CODES.INSUFFICIENT_PRIVILEGE
          ? 'refused'
          : 'failed'
    if (detail.code === DEPLOYMENT_CLI_ERROR_CODES.INVALID_ARGUMENTS) {
      process.stderr.write(`${usage()}\n`)
    }
    const startedAt = new Date().toISOString()
    const failureEnvelope = (subjectName: string | null): DeploymentCliEnvelope =>
      buildDeploymentCliEnvelope({
        command: TENANT_BOOTSTRAP_COMMAND,
        commandVersion: TENANT_BOOTSTRAP_COMMAND_VERSION,
        mode: options?.execute ? 'apply' : 'plan',
        outcome,
        runId: randomUUID(),
        idempotencyKey: options?.idempotencyKey ?? null,
        correlationId: `${TENANT_BOOTSTRAP_COMMAND}-cli:${randomUUID()}`,
        systemIdentifier: 'unknown',
        subject: { kind: 'tenant', id: null, name: subjectName },
        result: {},
        error: detail,
        startedAt,
        finishedAt: startedAt,
      })
    // The subject name is caller-supplied. If it is the reason the scrubber
    // refuses to publish, the failure still has to be reportable, so it is
    // dropped rather than allowed to suppress the result.
    let envelope: DeploymentCliEnvelope
    try {
      envelope = failureEnvelope(options?.name ?? null)
    } catch {
      envelope = failureEnvelope(null)
    }
    const outputPath = options?.outputPath ?? requestedOutputPath
    if (outputPath) writeDeploymentCliEnvelopeFile(outputPath, envelope)
    if (wantsJson) process.stdout.write(serializeDeploymentCliEnvelope(envelope))
    process.stderr.write(formatDeploymentCliErrorLine(TENANT_BOOTSTRAP_COMMAND, detail))
    return deploymentCliExitCode(envelope)
  } finally {
    // The pool keeps idle clients for 30s without allowExitOnIdle, so a command
    // that does not close it appears to hang long after it has printed.
    await closeDatabase()
  }
}

const isEntrypoint = process.argv[1]?.replaceAll('\\', '/').endsWith('/bootstrap-tenant.ts')
if (isEntrypoint) {
  void main().then(
    (exitCode) => {
      process.exitCode = exitCode
    },
    (error: unknown) => {
      process.stderr.write(
        formatDeploymentCliErrorLine(TENANT_BOOTSTRAP_COMMAND, toDeploymentCliError(error))
      )
      process.exitCode = DEPLOYMENT_CLI_EXIT_CODES.unknown
    }
  )
}
