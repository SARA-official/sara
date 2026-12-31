import { describe, expect, it } from 'vitest'

import {
  DEPLOYMENT_CLI_ERROR_CODES,
  DEPLOYMENT_CLI_EXIT_CODES,
  deploymentCliExitCode,
  toDeploymentCliError,
} from '../deployment-cli/resultContract'
import type { TenantBootstrapOperationView } from '../services/TenantBootstrapService'
import {
  assertFixedDemoTenantTargetEnvironment,
  outcomeForOperation,
  parseTenantBootstrapArgs,
  usage,
} from './bootstrap-tenant'

const actorId = '20000000-0000-4000-8000-000000000001'
const operationId = '30000000-0000-4000-8000-000000000002'
const tenantId = '40000000-0000-4000-8000-000000000003'
const idempotencyKey = '50000000-0000-4000-8000-000000000004'

// Production-shaped: this is the exact view publicOperation() returns, so a
// change to the service's result shape breaks these tests instead of passing
// against a hand-invented one.
function operationView(
  overrides: Partial<TenantBootstrapOperationView> = {}
): TenantBootstrapOperationView {
  return {
    id: operationId,
    status: 'succeeded',
    current_step: 'complete',
    tenant: { id: tenantId, name: 'Acme GmbH' },
    owner_email: 'owner@acme.example',
    owner_role: 'admin',
    invitation_available: true,
    invitation_claimed_at: null,
    invitation_expires_at: '2026-08-24T09:00:00.000Z',
    created_at: '2026-08-10T09:00:00.000Z',
    updated_at: '2026-08-10T09:00:12.000Z',
    completed_at: '2026-08-10T09:00:12.000Z',
    steps: [
      { key: 'tenant', status: 'succeeded', message: null, updated_at: null },
      { key: 'complete', status: 'succeeded', message: null, updated_at: null },
    ],
    error: null,
    ...overrides,
  }
}

const exitFor = (view: TenantBootstrapOperationView, preexisting: boolean): number =>
  deploymentCliExitCode(outcomeForOperation(view, preexisting))

describe('tenant:bootstrap argument parsing', () => {
  it('defaults to a non-mutating plan', () => {
    const options = parseTenantBootstrapArgs([
      '--name',
      'Acme GmbH',
      '--owner-email',
      'owner@acme.example',
    ])
    expect(options).toMatchObject({
      name: 'Acme GmbH',
      ownerEmail: 'owner@acme.example',
      ownerRole: 'admin',
      execute: false,
      json: false,
      outputPath: null,
      idempotencyKey: null,
      operationId: null,
    })
  })

  it('accepts a caller-supplied idempotency key and machine output targets', () => {
    const options = parseTenantBootstrapArgs([
      '--name=Acme GmbH',
      '--owner-email=owner@acme.example',
      '--execute',
      `--actor-user-id=${actorId}`,
      '--reason=CP provisioning run 42',
      `--idempotency-key=${idempotencyKey}`,
      '--json',
      '--output=/tmp/tenant-bootstrap.json',
    ])
    expect(options).toMatchObject({
      execute: true,
      actorUserId: actorId,
      reason: 'CP provisioning run 42',
      idempotencyKey,
      json: true,
      outputPath: '/tmp/tenant-bootstrap.json',
    })
  })

  it('parses the fixed Demo path only for its exact identity and idempotency key', () => {
    expect(
      parseTenantBootstrapArgs([
        '--fixed-demo-tenant',
        '--name=Northstar Digital GmbH',
        '--owner-email=northstar-owner@demo.example',
        `--idempotency-key=${idempotencyKey}`,
      ])
    ).toMatchObject({ fixedDemoTenant: true, idempotencyKey })
    expect(() =>
      parseTenantBootstrapArgs([
        '--fixed-demo-tenant',
        '--name=Acme',
        '--owner-email=owner@acme.example',
        `--idempotency-key=${idempotencyKey}`,
      ])
    ).toThrow('--fixed-demo-tenant requires the Northstar identity')
    expect(() =>
      parseTenantBootstrapArgs([
        '--fixed-demo-tenant',
        '--name=Northstar Digital GmbH',
        '--owner-email=northstar-owner@demo.example',
      ])
    ).toThrow('--fixed-demo-tenant requires the Northstar identity')
  })

  it('allows the fixed tenant only when Core is bound to the isolated Demo database URL', () => {
    const demoUrl = 'postgresql://sara:secret@127.0.0.1:55322/postgres'
    expect(() =>
      assertFixedDemoTenantTargetEnvironment({
        SARA_RUNTIME_ENVIRONMENT: 'demo',
        DATABASE_URL: demoUrl,
        SARA_DEMO_DATABASE_URL: demoUrl,
      })
    ).not.toThrow()

    for (const env of [
      { SARA_RUNTIME_ENVIRONMENT: 'dev', DATABASE_URL: demoUrl, SARA_DEMO_DATABASE_URL: demoUrl },
      {
        SARA_RUNTIME_ENVIRONMENT: 'demo',
        DATABASE_URL: demoUrl,
        SARA_DEMO_DATABASE_URL: 'postgresql://sara:secret@127.0.0.1:5432/postgres',
      },
      {
        SARA_RUNTIME_ENVIRONMENT: 'demo',
        DATABASE_URL: 'postgresql://sara:secret@db:5432/postgres',
        SARA_DEMO_DATABASE_URL: 'postgresql://sara:secret@db:5432/postgres',
      },
    ]) {
      expect(() => assertFixedDemoTenantTargetEnvironment(env)).toThrow()
    }
  })

  it('rejects invocations that cannot be executed, before any connection is opened', () => {
    const cases: Array<[string[], string]> = [
      [['--owner-email=owner@acme.example'], '--name and --owner-email are required'],
      [
        ['--name=Acme', '--owner-email=owner@acme.example', '--execute'],
        '--execute requires --actor-user-id and --reason',
      ],
      [['--name=Acme', '--owner-email=owner@acme.example', '--owner-role=viewer'], 'must be admin'],
      [
        ['--name=Acme', '--owner-email=owner@acme.example', '--actor-user-id=not-a-uuid'],
        '--actor-user-id must be a UUID',
      ],
      [[`--operation-id=${operationId}`], '--operation-id resumes an apply and requires --execute'],
      [
        [
          `--operation-id=${operationId}`,
          '--execute',
          `--actor-user-id=${actorId}`,
          '--reason=resume',
          `--idempotency-key=${idempotencyKey}`,
        ],
        '--idempotency-key is unused',
      ],
      [
        [
          '--name=Acme',
          '--owner-email=owner@acme.example',
          '--execute',
          `--actor-user-id=${actorId}`,
          '--reason=go',
          '--idempotency-key=deploy-2026-08-10',
        ],
        '--idempotency-key must be a UUID',
      ],
    ]
    for (const [argv, message] of cases) {
      expect(() => parseTenantBootstrapArgs(argv), argv.join(' ')).toThrow(message)
    }
  })

  it('reports a malformed invocation as a caller error, exit 3', () => {
    let thrown: unknown
    try {
      parseTenantBootstrapArgs(['--owner-email=owner@acme.example'])
    } catch (error) {
      thrown = error
    }
    const detail = toDeploymentCliError(thrown)
    expect(detail.code).toBe(DEPLOYMENT_CLI_ERROR_CODES.INVALID_ARGUMENTS)
    expect(detail.retryable).toBe(false)
    expect(deploymentCliExitCode({ outcome: 'failed', error: detail })).toBe(
      DEPLOYMENT_CLI_EXIT_CODES.caller
    )
  })

  it('documents the exit taxonomy in its own usage text', () => {
    const text = usage()
    for (const fragment of [
      '--json',
      '--output',
      '--idempotency-key',
      '--operation-id',
      '--fixed-demo-tenant',
    ]) {
      expect(text).toContain(fragment)
    }
    expect(text).toContain('5 partial, resume with --operation-id')
  })
})

describe('tenant:bootstrap operation outcomes', () => {
  it('reports a completed bootstrap as succeeded, exit 0', () => {
    const view = operationView()
    expect(outcomeForOperation(view, false)).toEqual({ outcome: 'succeeded', error: null })
    expect(exitFor(view, false)).toBe(DEPLOYMENT_CLI_EXIT_CODES.success)
  })

  it('reports a genuine re-run as already_applied, still exit 0', () => {
    const view = operationView()
    expect(outcomeForOperation(view, true)).toEqual({ outcome: 'already_applied', error: null })
    expect(exitFor(view, true)).toBe(DEPLOYMENT_CLI_EXIT_CODES.success)
  })

  it('reports a half-provisioned tenant as partial, exit 5, and demands reconciliation', () => {
    const view = operationView({
      status: 'partial',
      current_step: 'standard_team',
      completed_at: null,
      error: { code: 'BOOTSTRAP_STEP_FAILED', message: 'Tenant bootstrap could not complete.' },
    })
    const mapped = outcomeForOperation(view, false)
    expect(mapped.outcome).toBe('partial')
    expect(mapped.error).toMatchObject({
      code: 'BOOTSTRAP_STEP_FAILED',
      retryable: false,
      reconcile_required: true,
    })
    expect(exitFor(view, false)).toBe(DEPLOYMENT_CLI_EXIT_CODES.partial)
  })

  it('reports a fully failed bootstrap by its target-state code, exit 2, not exit 0', () => {
    const view = operationView({
      status: 'failed',
      current_step: 'tenant',
      tenant: null,
      completed_at: null,
      invitation_available: false,
      invitation_expires_at: null,
      error: {
        code: 'TENANT_NAME_CONFLICT',
        message: 'A tenant with this name already exists.',
      },
    })
    expect(outcomeForOperation(view, false).outcome).toBe('failed')
    expect(exitFor(view, false)).toBe(DEPLOYMENT_CLI_EXIT_CODES.target_state)
  })

  it('reports an operation still running as unknown, exit 6', () => {
    const view = operationView({ status: 'running', current_step: 'policy', completed_at: null })
    const mapped = outcomeForOperation(view, false)
    expect(mapped.outcome).toBe('unknown')
    expect(mapped.error).toMatchObject({ retryable: false, reconcile_required: true })
    expect(exitFor(view, false)).toBe(DEPLOYMENT_CLI_EXIT_CODES.unknown)
  })

  it('reports an authorization refusal as exit 4', () => {
    const detail = toDeploymentCliError(
      Object.assign(new Error('permission denied for table tenant'), { code: '42501' })
    )
    expect(deploymentCliExitCode({ outcome: 'refused', error: detail })).toBe(
      DEPLOYMENT_CLI_EXIT_CODES.refused
    )
  })
})
