import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { OperationError } from '../utils/errors'
import {
  DEPLOYMENT_CLI_ERROR_CODES,
  DEPLOYMENT_CLI_EXIT_CODES,
  DEPLOYMENT_CLI_OUTCOMES,
  DEPLOYMENT_CLI_RESULT_SCHEMA,
  assertNoSecrets,
  buildDeploymentCliEnvelope,
  classifyDeploymentCliErrorCode,
  deploymentCliExitCode,
  formatDeploymentCliErrorLine,
  serializeDeploymentCliEnvelope,
  toDeploymentCliError,
  writeDeploymentCliEnvelopeFile,
  type BuildDeploymentCliEnvelopeInput,
  type DeploymentCliErrorDetail,
  type DeploymentCliOutcome,
} from './resultContract'

const startedAt = '2026-08-10T09:00:00.000Z'
const finishedAt = '2026-08-10T09:00:12.000Z'
const runId = '3f2b6a10-0f1e-4a2b-8c3d-4e5f60718293'
const tenantId = '10000000-0000-4000-8000-000000000001'

function envelopeInput(
  overrides: Partial<BuildDeploymentCliEnvelopeInput> = {}
): BuildDeploymentCliEnvelopeInput {
  return {
    command: 'tenant:bootstrap',
    commandVersion: '1.0.0',
    mode: 'apply',
    outcome: 'succeeded',
    runId,
    idempotencyKey: 'deploy-2026-08-10-acme',
    correlationId: `tenant:bootstrap-cli:${runId}`,
    systemIdentifier: '7401234567890123456',
    subject: { kind: 'tenant', id: tenantId, name: 'Acme GmbH' },
    steps: [
      { key: 'tenant', status: 'succeeded', message: null, updated_at: startedAt },
      { key: 'complete', status: 'succeeded', message: null, updated_at: finishedAt },
    ],
    result: { operation_id: '20000000-0000-4000-8000-000000000002', operation_status: 'succeeded' },
    error: null,
    startedAt,
    finishedAt,
    ...overrides,
  }
}

const failureDetail = (
  overrides: Partial<DeploymentCliErrorDetail> = {}
): DeploymentCliErrorDetail => ({
  code: DEPLOYMENT_CLI_ERROR_CODES.TENANT_NAME_CONFLICT,
  message: 'Tenant with this name already exists',
  retryable: false,
  reconcile_required: false,
  ...overrides,
})

const temporaryDirectories: string[] = []
afterAll(() => {
  for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
})

describe('deployment CLI result envelope', () => {
  it('stamps the frozen schema id and normalizes optional fields', () => {
    const envelope = buildDeploymentCliEnvelope(envelopeInput())
    expect(envelope.schema).toBe(DEPLOYMENT_CLI_RESULT_SCHEMA)
    expect(envelope.schema).toBe('sara.deployment-cli-result.v1')
    expect(envelope).toMatchObject({
      command: 'tenant:bootstrap',
      command_version: '1.0.0',
      mode: 'apply',
      outcome: 'succeeded',
      run_id: runId,
      idempotency_key: 'deploy-2026-08-10-acme',
      target: { system_identifier: '7401234567890123456' },
      subject: { kind: 'tenant', id: tenantId, name: 'Acme GmbH' },
      error: null,
    })
    expect(envelope.steps).toHaveLength(2)
    expect(serializeDeploymentCliEnvelope(envelope).endsWith('\n')).toBe(true)
    expect(serializeDeploymentCliEnvelope(envelope).trimEnd()).not.toContain('\n')
  })

  it('keeps the outcome vocabulary frozen', () => {
    expect([...DEPLOYMENT_CLI_OUTCOMES]).toEqual([
      'succeeded',
      'already_applied',
      'partial',
      'refused',
      'failed',
      'unknown',
    ])
  })

  it('refuses shapes that would claim the schema without honouring it', () => {
    expect(() =>
      buildDeploymentCliEnvelope(envelopeInput({ outcome: 'nearly' as DeploymentCliOutcome }))
    ).toThrow('frozen vocabulary')
    expect(() =>
      buildDeploymentCliEnvelope(envelopeInput({ outcome: 'succeeded', error: failureDetail() }))
    ).toThrow('must not carry an error')
    expect(() =>
      buildDeploymentCliEnvelope(envelopeInput({ outcome: 'failed', error: null }))
    ).toThrow('must carry an error')
    expect(() =>
      buildDeploymentCliEnvelope(
        envelopeInput({ outcome: 'failed', error: failureDetail({ code: 'lower_case' }) })
      )
    ).toThrow('stable upper-case machine code')
    expect(() => buildDeploymentCliEnvelope(envelopeInput({ commandVersion: '1' }))).toThrow(
      'three-part version'
    )
  })
})

describe('exit taxonomy', () => {
  const exitFor = (outcome: DeploymentCliOutcome, error: DeploymentCliErrorDetail | null): number =>
    deploymentCliExitCode(buildDeploymentCliEnvelope(envelopeInput({ outcome, error })))

  it('reports success and an idempotent re-run as exit 0, distinguished by outcome', () => {
    const applied = buildDeploymentCliEnvelope(envelopeInput({ outcome: 'succeeded' }))
    const replayed = buildDeploymentCliEnvelope(envelopeInput({ outcome: 'already_applied' }))
    expect(deploymentCliExitCode(applied)).toBe(DEPLOYMENT_CLI_EXIT_CODES.success)
    expect(deploymentCliExitCode(replayed)).toBe(DEPLOYMENT_CLI_EXIT_CODES.success)
    expect(applied.outcome).not.toBe(replayed.outcome)
  })

  it('reports a partially applied bootstrap as exit 5, not as a plain failure', () => {
    expect(
      exitFor(
        'partial',
        failureDetail({
          code: 'BOOTSTRAP_STEP_FAILED',
          message: 'Tenant bootstrap could not complete.',
          reconcile_required: true,
        })
      )
    ).toBe(DEPLOYMENT_CLI_EXIT_CODES.partial)
  })

  it('reports an authorization refusal as exit 4', () => {
    expect(exitFor('refused', failureDetail({ code: DEPLOYMENT_CLI_ERROR_CODES.FORBIDDEN }))).toBe(
      DEPLOYMENT_CLI_EXIT_CODES.refused
    )
  })

  it('separates caller error from target-state error inside the failed outcome', () => {
    expect(
      exitFor('failed', failureDetail({ code: DEPLOYMENT_CLI_ERROR_CODES.VALIDATION_ERROR }))
    ).toBe(DEPLOYMENT_CLI_EXIT_CODES.caller)
    expect(
      exitFor('failed', failureDetail({ code: DEPLOYMENT_CLI_ERROR_CODES.CONFIRMATION_FAILED }))
    ).toBe(DEPLOYMENT_CLI_EXIT_CODES.caller)
    expect(
      exitFor('failed', failureDetail({ code: DEPLOYMENT_CLI_ERROR_CODES.TENANT_NAME_CONFLICT }))
    ).toBe(DEPLOYMENT_CLI_EXIT_CODES.target_state)
    expect(
      exitFor('failed', failureDetail({ code: DEPLOYMENT_CLI_ERROR_CODES.STALE_PREVIEW }))
    ).toBe(DEPLOYMENT_CLI_EXIT_CODES.target_state)
  })

  it('reports an undeterminable outcome as exit 6 rather than as a retryable failure', () => {
    expect(
      exitFor(
        'unknown',
        failureDetail({
          code: DEPLOYMENT_CLI_ERROR_CODES.DATABASE_CONNECTION_LOST,
          reconcile_required: true,
        })
      )
    ).toBe(DEPLOYMENT_CLI_EXIT_CODES.unknown)
  })

  it('classifies unmapped product codes by status rather than defaulting to retry', () => {
    expect(classifyDeploymentCliErrorCode('SOME_NEW_CODE', 403)).toBe('refusal')
    expect(classifyDeploymentCliErrorCode('SOME_NEW_CODE', 409)).toBe('target_state')
    expect(classifyDeploymentCliErrorCode('SOME_NEW_CODE', 422)).toBe('caller')
    expect(classifyDeploymentCliErrorCode('SOME_NEW_CODE', 500)).toBe('infrastructure')
  })
})

describe('error translation', () => {
  it('forwards product error codes and messages verbatim', () => {
    const detail = toDeploymentCliError(
      new OperationError('Tenant with this name already exists', 'TENANT_NAME_CONFLICT', 409)
    )
    expect(detail).toEqual({
      code: 'TENANT_NAME_CONFLICT',
      message: 'Tenant with this name already exists',
      retryable: false,
      reconcile_required: false,
    })
  })

  it('never forwards raw driver text, and keeps the SQLSTATE meaning', () => {
    const driverError = Object.assign(
      new Error('relation "tenant" does not exist at /srv/sara/secret-path'),
      { code: '42P01' }
    )
    const detail = toDeploymentCliError(driverError)
    expect(detail.code).toBe(DEPLOYMENT_CLI_ERROR_CODES.DEPLOYMENT_CLI_FAILED)
    expect(detail.message).not.toContain('/srv/sara')

    const denied = Object.assign(new Error('permission denied for table tenant'), { code: '42501' })
    expect(toDeploymentCliError(denied).code).toBe(
      DEPLOYMENT_CLI_ERROR_CODES.INSUFFICIENT_PRIVILEGE
    )
  })

  it('treats a lost connection as unknown rather than failed', () => {
    const lost = Object.assign(new Error('Connection terminated unexpectedly'), { code: '08006' })
    const detail = toDeploymentCliError(lost)
    expect(detail).toMatchObject({
      code: DEPLOYMENT_CLI_ERROR_CODES.DATABASE_CONNECTION_LOST,
      retryable: false,
      reconcile_required: true,
    })
  })

  it('marks an unrepairable infrastructure prerequisite as non-retryable', () => {
    const detail = toDeploymentCliError(
      new OperationError(
        'Tenant bootstrap cryptography is not configured',
        'BOOTSTRAP_CRYPTO_UNAVAILABLE',
        503
      )
    )
    expect(detail.retryable).toBe(false)
    expect(
      deploymentCliExitCode({
        outcome: 'failed',
        error: detail,
      })
    ).toBe(DEPLOYMENT_CLI_EXIT_CODES.infrastructure)
  })

  it('prints one bounded stderr line instead of a stack trace', () => {
    expect(
      formatDeploymentCliErrorLine('tenant-bootstrap', {
        code: 'TENANT_NAME_CONFLICT',
        message: 'Tenant with this name\n  already exists',
      })
    ).toBe('[tenant-bootstrap] TENANT_NAME_CONFLICT: Tenant with this name already exists\n')
    expect(
      formatDeploymentCliErrorLine('tenant-bootstrap', { code: 'not a code', message: 'boom' })
    ).toBe('[tenant-bootstrap] DEPLOYMENT_CLI_FAILED: boom\n')
  })
})

describe('secret scrubbing', () => {
  // The bootstrap preview token is an HMAC-signed capability of exactly this
  // shape. It used to be printed in full on stdout.
  const previewToken =
    'eyJ2IjoxLCJwcmV2aWV3SWQiOiI4YzNkNGU1Zi02MDcxLTQyODMtOTRhNS1iNmM3ZDhlOWYwYTEifQ' +
    '.Zm9vYmFyYmF6cXV4Y29ycmdlZ3JhdWx0Z2FycGx5d2FsZG9mcmVk'

  it('rejects an envelope that still carries a preview token under its own key', () => {
    expect(() =>
      buildDeploymentCliEnvelope(
        envelopeInput({ result: { preview_hash: 'a'.repeat(64), preview_token: previewToken } })
      )
    ).toThrow('credential-shaped key')
  })

  it('rejects a preview token smuggled under an innocent key', () => {
    expect(() =>
      buildDeploymentCliEnvelope(envelopeInput({ result: { plan_reference: previewToken } }))
    ).toThrow('signed capability token')
  })

  it('rejects a connection URL carrying credentials', () => {
    expect(() =>
      assertNoSecrets({ result: { dsn: 'postgresql://sara:hunter2@127.0.0.1:5432/sara' } })
    ).toThrow('connection URL with credentials')
  })

  it('accepts the legitimate correlation fields the contract requires', () => {
    const envelope = buildDeploymentCliEnvelope(
      envelopeInput({
        idempotencyKey: 'deploy-2026-08-10-acme',
        result: { preview_hash: 'b'.repeat(64), preview_id: runId },
      })
    )
    expect(envelope.idempotency_key).toBe('deploy-2026-08-10-acme')
    expect(envelope.result.preview_hash).toBe('b'.repeat(64))
  })
})

describe('atomic publication', () => {
  it('writes the envelope as the authoritative copy and reads back identical bytes', () => {
    const directory = mkdtempSync(join(tmpdir(), 'sara-deployment-cli-'))
    temporaryDirectories.push(directory)
    const path = join(directory, 'nested', 'result.json')
    const envelope = buildDeploymentCliEnvelope(envelopeInput())
    writeDeploymentCliEnvelopeFile(path, envelope)
    expect(readFileSync(path, 'utf8')).toBe(serializeDeploymentCliEnvelope(envelope))
    expect(JSON.parse(readFileSync(path, 'utf8')).schema).toBe(DEPLOYMENT_CLI_RESULT_SCHEMA)
  })
})
