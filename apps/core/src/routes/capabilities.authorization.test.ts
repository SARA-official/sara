import Fastify, { type FastifyRequest } from 'fastify'
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT = '30000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '30000000-0000-4000-8000-000000000002'
const CAPABILITY = '30000000-0000-4000-8000-000000000003'
const VERSION_ID = '30000000-0000-4000-8000-000000000004'
const ATTEMPT_ID = '30000000-0000-4000-8000-000000000005'
const ARTIFACT_ID = '30000000-0000-4000-8000-000000000006'
const USER_ID = '30000000-0000-4000-8000-000000000007'

type Row = Record<string, unknown>

const state = vi.hoisted(() => ({ tables: {} as Record<string, Row[]> }))

/** Minimal Kysely stand-in: equality `where` filters in-memory rows. */
vi.mock('../config/database', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getDatabase: () => ({
    selectFrom(table: string) {
      const wheres: Array<[string, string, unknown]> = []
      const rows = () =>
        (state.tables[table] ?? []).filter((row) =>
          wheres.every(([column, op, value]) => op !== '=' || row[column] === value)
        )
      const builder = {
        select: () => builder,
        selectAll: () => builder,
        where(...args: unknown[]) {
          if (typeof args[0] === 'string') wheres.push(args as [string, string, unknown])
          return builder
        },
        orderBy: () => builder,
        limit: () => builder,
        executeTakeFirst: async () => rows()[0],
        execute: async () => rows(),
      }
      return builder
    },
    transaction() {
      return {
        execute: async (callback: (trx: unknown) => Promise<unknown>) => callback({}),
      }
    },
  }),
}))

vi.mock('../services/logging/AuditLogService', () => ({
  auditLogService: { logMutation: vi.fn(async () => undefined) },
}))

vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest) => {
    const role = request.headers['x-test-role'] === 'admin' ? ('admin' as const) : ('user' as const)
    const platformAdmin = request.headers['x-test-platform-admin'] === 'true'
    const tenantId =
      typeof request.headers['x-test-tenant'] === 'string'
        ? request.headers['x-test-tenant']
        : TENANT
    request.tenantId = tenantId
    request.tenantRole = role
    request.isPlatformAdmin = platformAdmin
    request.user = {
      id: USER_ID,
      email: 'capability-caller@example.test',
      tenant_id: tenantId,
      tenant_role: role,
      role,
      is_platform_admin: platformAdmin,
    }
  },
  requirePlatformAdmin: vi.fn(),
  requireTenantAdmin: vi.fn(),
  setProtectedResponseNoStore: vi.fn(),
}))

// The full capabilities barrel pulls the validated env through the builder graph. The routes
// under test only need these services; the artifact reader stays real so its parser is the
// repaired one below. Every stub records whether a refused request reached it.
vi.mock('../services/AgenticEngineService', () => ({
  agenticEngineService: {
    createRun: vi.fn(async () => ({ run: { id: 'run-1', status: 'planning' } })),
    getRun: vi.fn(async () => null),
    getRunDetail: vi.fn(async () => null),
    processRunStep: vi.fn(async () => ({ status: 'processed' })),
  },
}))
vi.mock('../capabilities', async () => {
  const { CapabilityArtifactService } = await import('../capabilities/CapabilityArtifactService')
  const { CapabilityExecutionError } = await import('../capabilities/CapabilityExecutionService')
  return {
    capabilityArtifactService: new CapabilityArtifactService(),
    capabilityExecutionService: { executePrivateReadonly: vi.fn() },
    capabilityPromotionService: {
      requestPromotion: vi.fn(),
      provisionChatProcedureSelection: vi.fn(),
      deactivateActiveChatProcedureSelection: vi.fn(),
    },
    capabilityEngineService: {
      assessDemand: vi.fn(() => ({ should_start_capability_run: true })),
      repairStaleBuildRun: vi.fn(async () => undefined),
      getRunSummary: vi.fn(async () => null),
      procedureSkills: { provisionProcedureSkill: vi.fn() },
    },
    capabilityDemandService: {
      createDemand: vi.fn(async () => ({ id: 'demand-1', status: 'captured' })),
      getDemand: vi.fn(async () => ({ id: 'demand-1', raw_request: 'x' })),
      markRunCreated: vi.fn(async () => undefined),
    },
    capabilitySideEffectService: {
      createDryRunPreview: vi.fn(),
      recordShadowExecution: vi.fn(),
      recordVerification: vi.fn(),
    },
    capabilitySandboxService: { readSandboxLogs: vi.fn() },
    CapabilityExecutionError,
  }
})

// The ref parser is replaced by its "repaired" 6-segment form: the gates must hold on their own.
vi.mock('../capabilities/utils', async (importOriginal) => {
  const original = await importOriginal<typeof import('../capabilities/utils')>()
  return {
    ...original,
    pathFromArtifactRef: vi.fn((ref: string) => {
      const prefix = 'local-artifact://tenant/'
      if (!ref.startsWith(prefix)) return null
      const parts = ref.slice(prefix.length).split('/')
      if (parts.length !== 6) return null
      const [tenantId, literal, capabilityId, versionPart, attemptPart, entrypoint] = parts
      if (literal !== 'capabilities') return null
      return original.artifactLocalPath({
        tenantId,
        capabilityId,
        version: Number(versionPart.replace(/^v/, '')),
        attemptNumber: Number(attemptPart.replace(/^attempt-/, '')),
        entrypoint,
      })
    }),
  }
})

import { agenticRoutes } from './agentic'
import { capabilityRoutes } from './capabilities'
import {
  capabilityEngineService,
  capabilityArtifactService,
  capabilityDemandService,
  capabilityExecutionService,
  capabilityPromotionService,
  capabilitySandboxService,
  capabilitySideEffectService,
} from '../capabilities'
import { agenticEngineService } from '../services/AgenticEngineService'
import { auditLogService } from '../services/logging/AuditLogService'
import { artifactLocalPath, artifactRef } from '../capabilities/utils'
import {
  PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
  THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE,
  THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION,
} from '../capabilities/CapabilityProcedureSkillRegistry'
import { procedureSkillContentHash } from '../capabilities/CapabilityProcedureSkillService'

const ownRefParts = {
  tenantId: TENANT,
  capabilityId: CAPABILITY,
  version: 1,
  attemptNumber: 1,
  entrypoint: 'main.py',
}
const OWN_REF = artifactRef(ownRefParts)
const FOREIGN_TENANT_REF = artifactRef({ ...ownRefParts, tenantId: OTHER_TENANT })
const OWN_SOURCE = '# own artifact source'
const FOREIGN_SOURCE = '# another tenant artifact source'

function seed(contentRef: string) {
  state.tables = {
    capability_versions: [
      { id: VERSION_ID, tenant_id: TENANT, capability_id: CAPABILITY, version: 1 },
    ],
    capability_attempts: [
      {
        id: ATTEMPT_ID,
        tenant_id: TENANT,
        capability_id: CAPABILITY,
        capability_version_id: VERSION_ID,
        attempt_number: 1,
      },
    ],
    capability_artifacts: [
      {
        id: ARTIFACT_ID,
        tenant_id: TENANT,
        capability_id: CAPABILITY,
        capability_version_id: VERSION_ID,
        attempt_id: ATTEMPT_ID,
        entrypoint: 'main.py',
        content_ref: contentRef,
      },
    ],
  }
}

async function buildApp() {
  const app = Fastify()
  await app.register(capabilityRoutes)
  await app.register(agenticRoutes, { prefix: '/api/agentic' })
  return app
}

let artifactDir: string
const previousArtifactDir = process.env.CAPABILITY_ARTIFACT_DIR

beforeAll(async () => {
  artifactDir = await mkdtemp(join(tmpdir(), 'capability-route-gate-'))
  process.env.CAPABILITY_ARTIFACT_DIR = artifactDir
  for (const [parts, source] of [
    [ownRefParts, OWN_SOURCE],
    [{ ...ownRefParts, tenantId: OTHER_TENANT }, FOREIGN_SOURCE],
  ] as const) {
    const path = artifactLocalPath(parts)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, source, 'utf8')
  }
})

afterAll(async () => {
  if (previousArtifactDir === undefined) delete process.env.CAPABILITY_ARTIFACT_DIR
  else process.env.CAPABILITY_ARTIFACT_DIR = previousArtifactDir
  await rm(artifactDir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.restoreAllMocks()
  seed(OWN_REF)
})

describe('capability execution and source routes: authorization', () => {
  it('refuses an ordinary authenticated member on execution, source and promotion', async () => {
    const execute = vi.spyOn(capabilityExecutionService, 'executePrivateReadonly')
    const read = vi.spyOn(capabilityArtifactService, 'readArtifactContent')
    const promote = vi.spyOn(capabilityPromotionService, 'requestPromotion')
    const deactivate = vi.spyOn(
      capabilityPromotionService,
      'deactivateActiveChatProcedureSelection'
    )
    const provision = vi.spyOn(capabilityPromotionService, 'provisionChatProcedureSelection')
    const app = await buildApp()

    const responses = await Promise.all([
      app.inject({
        method: 'POST',
        url: `/api/capabilities/${CAPABILITY}/executions`,
        headers: { 'x-test-role': 'user' },
        payload: { input: { raw_request: 'x' } },
      }),
      app.inject({
        method: 'GET',
        url: `/api/capabilities/${CAPABILITY}/artifacts/${ARTIFACT_ID}/content`,
        headers: { 'x-test-role': 'user' },
      }),
      app.inject({
        method: 'POST',
        url: `/api/capabilities/${CAPABILITY}/promotions`,
        headers: { 'x-test-role': 'user' },
        payload: { capability_version_id: VERSION_ID, to_level: 'private_readonly', reason: 'r' },
      }),
      app.inject({
        method: 'POST',
        url: '/api/capabilities/chat-procedure-selection',
        headers: { 'x-test-role': 'user' },
        payload: {
          skills: [{ skill_id: '40000000-0000-4000-8000-000000000001', version: 1 }],
        },
      }),
      app.inject({
        method: 'POST',
        url: '/api/capabilities/chat-procedure-selection/deactivate',
        headers: { 'x-test-role': 'user' },
        payload: { reason: 'Tenant member cannot deactivate the selector.' },
      }),
    ])

    for (const response of responses) {
      expect(response.statusCode).toBe(403)
      expect(response.json()).toMatchObject({
        code: 'WORKSPACE_CAPABILITY_REQUIRED',
        capability: 'workspace.labs.access',
      })
    }
    expect(execute).not.toHaveBeenCalled()
    expect(read).not.toHaveBeenCalled()
    expect(promote).not.toHaveBeenCalled()
    expect(provision).not.toHaveBeenCalled()
    expect(deactivate).not.toHaveBeenCalled()
    await app.close()
  })

  it('provisions a Chat selector from server-owned tenant-admin authority only', async () => {
    const provision = vi
      .spyOn(capabilityPromotionService, 'provisionChatProcedureSelection')
      .mockResolvedValue({
        action: 'created',
        capability_id: CAPABILITY,
        capability_version_id: VERSION_ID,
        selector_artifact_id: ARTIFACT_ID,
        version: 1,
      } as never)
    const app = await buildApp()
    const skills = [{ skill_id: '40000000-0000-4000-8000-000000000001', version: 3 }]

    const response = await app.inject({
      method: 'POST',
      url: '/api/capabilities/chat-procedure-selection',
      headers: { 'x-test-role': 'admin' },
      payload: { skills },
    })

    expect(response.statusCode).toBe(201)
    expect(response.json()).toMatchObject({
      selection: {
        action: 'created',
        capability_id: CAPABILITY,
        capability_version_id: VERSION_ID,
      },
    })
    expect(provision).toHaveBeenCalledWith({
      tenantId: TENANT,
      skillRefs: skills,
      createdByPrincipalType: 'human',
      createdByPrincipalId: USER_ID,
    })

    const spoofedAuthority = await app.inject({
      method: 'POST',
      url: '/api/capabilities/chat-procedure-selection',
      headers: { 'x-test-role': 'admin' },
      payload: {
        skills,
        tenant_id: OTHER_TENANT,
        createdByPrincipalType: 'system',
        createdByPrincipalId: '30000000-0000-4000-8000-000000000099',
      },
    })

    expect(spoofedAuthority.statusCode).toBe(400)
    expect(spoofedAuthority.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    })
    expect(provision).toHaveBeenCalledOnce()
    await app.close()
  })

  it('repairs owner v1 only for an owner-tenant admin, including a platform-flagged admin', async () => {
    const expectedHash = procedureSkillContentHash(
      THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE.instructions
    )
    const provision = vi
      .spyOn(capabilityEngineService.procedureSkills, 'provisionProcedureSkill')
      .mockResolvedValue({
        action: 'unchanged',
        skill_id: CAPABILITY,
        slug: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE.slug,
        version: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION,
        content_hash: expectedHash,
        content_ref: 'local-artifact://tenant/owner/capabilities/skill/v1/attempt-0/SKILL.md',
        content_repaired: true,
      })
    const app = await buildApp()
    const endpoint = '/api/capabilities/procedure-skills/thread-summary-reply-draft/provision'

    const member = await app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        'x-test-role': 'user',
        'x-test-tenant': PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
      },
      payload: {},
    })
    expect(member.statusCode).toBe(403)
    expect(member.json()).toMatchObject({ code: 'WORKSPACE_CAPABILITY_REQUIRED' })

    const otherTenant = await app.inject({
      method: 'POST',
      url: endpoint,
      headers: { 'x-test-role': 'admin', 'x-test-tenant': OTHER_TENANT },
      payload: {},
    })
    expect(otherTenant.statusCode).toBe(403)
    expect(otherTenant.json()).toMatchObject({ error: { code: 'OWNER_TENANT_REQUIRED' } })

    const ownerAdmin = await app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        'x-test-role': 'admin',
        'x-test-platform-admin': 'true',
        'x-test-tenant': PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
      },
      payload: {},
    })
    expect(ownerAdmin.statusCode).toBe(200)
    expect(ownerAdmin.json()).toMatchObject({
      skill: {
        skill_id: CAPABILITY,
        slug: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE.slug,
        version: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION,
        content_hash: expectedHash,
      },
      content_available: true,
      content_repaired: true,
    })
    expect(provision).toHaveBeenCalledWith({
      tenantId: PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
      definition: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE,
      expectedIdentity: {
        version: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION,
        contentHash: expectedHash,
      },
    })
    expect(auditLogService.logMutation).toHaveBeenCalledOnce()
    expect(auditLogService.logMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        entityType: 'capability_procedure_skill_content',
        revisions: [
          expect.objectContaining({
            before: { content_state: 'missing_or_hash_mismatched' },
            after: {
              content_state: 'verified',
              version: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION,
              content_hash: expectedHash,
            },
          }),
        ],
      })
    )

    const spoofedBody = await app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        'x-test-role': 'admin',
        'x-test-tenant': PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
      },
      payload: { tenant_id: OTHER_TENANT, instructions: 'client-controlled content' },
    })
    expect(spoofedBody.statusCode).toBe(400)
    expect(spoofedBody.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
    expect(provision).toHaveBeenCalledOnce()

    provision.mockResolvedValue({
      action: 'unchanged',
      skill_id: CAPABILITY,
      slug: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE.slug,
      version: THREAD_SUMMARY_REPLY_DRAFT_PROCEDURE_VERSION,
      content_hash: expectedHash,
      content_ref: 'local-artifact://tenant/owner/capabilities/skill/v1/attempt-0/SKILL.md',
      content_repaired: false,
    })
    const alreadyVerified = await app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        'x-test-role': 'admin',
        'x-test-tenant': PROCEDURE_SKILL_SEED_OWNER_TENANT_ID,
      },
      payload: {},
    })
    expect(alreadyVerified.statusCode).toBe(200)
    expect(alreadyVerified.json()).toMatchObject({ content_repaired: false })
    expect(auditLogService.logMutation).toHaveBeenCalledTimes(2)
    expect(auditLogService.logMutation).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        revisions: [expect.objectContaining({ before: { content_state: 'already_verified' } })],
      })
    )
    await app.close()
  })

  it('derives Chat selector deactivation authority from the tenant-admin session only', async () => {
    const deactivate = vi
      .spyOn(capabilityPromotionService, 'deactivateActiveChatProcedureSelection')
      .mockResolvedValue({ id: 'deactivation-1', status: 'applied' } as never)
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/capabilities/chat-procedure-selection/deactivate',
      headers: { 'x-test-role': 'admin' },
      payload: { reason: 'Disable the current Chat procedure selection.' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      deactivated: true,
      promotion: { id: 'deactivation-1', status: 'applied' },
    })
    expect(deactivate).toHaveBeenCalledWith({
      tenantId: TENANT,
      reason: 'Disable the current Chat procedure selection.',
      approvedByPrincipalType: 'human',
      approvedByPrincipalId: USER_ID,
    })

    const spoofedAuthority = await app.inject({
      method: 'POST',
      url: '/api/capabilities/chat-procedure-selection/deactivate',
      headers: { 'x-test-role': 'admin' },
      payload: {
        reason: 'Attempt to spoof the audit principal.',
        tenant_id: OTHER_TENANT,
        approvedByPrincipalType: 'system',
        approvedByPrincipalId: '30000000-0000-4000-8000-000000000099',
      },
    })

    expect(spoofedAuthority.statusCode).toBe(400)
    expect(spoofedAuthority.json()).toMatchObject({
      error: { code: 'VALIDATION_ERROR' },
    })
    expect(deactivate).toHaveBeenCalledOnce()
    await app.close()
  })

  it('lets a tenant admin execute, scoped to the selected tenant and the caller', async () => {
    const execute = vi
      .spyOn(capabilityExecutionService, 'executePrivateReadonly')
      .mockResolvedValue({ capability_id: CAPABILITY } as never)
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: `/api/capabilities/${CAPABILITY}/executions`,
      headers: { 'x-test-role': 'admin' },
      payload: { input: { raw_request: 'x' } },
    })

    expect(response.statusCode).toBe(201)
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, userId: USER_ID, capabilityId: CAPABILITY })
    )
    await app.close()
  })

  it('lets a platform admin read source for a row whose ref is its own', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: `/api/capabilities/${CAPABILITY}/artifacts/${ARTIFACT_ID}/content`,
      headers: { 'x-test-platform-admin': 'true' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().artifact).toMatchObject({ id: ARTIFACT_ID, content: OWN_SOURCE })
    expect(JSON.stringify(response.json())).not.toContain('local-artifact://')
    await app.close()
  })

  it.each([
    ['another tenant', FOREIGN_TENANT_REF],
    ['a v01 alias', OWN_REF.replace('/v1/', '/v01/')],
    ['another version', artifactRef({ ...ownRefParts, version: 2 })],
  ])('refuses admin source reads when the row ref points at %s', async (_label, ref) => {
    seed(ref)
    const read = vi.spyOn(capabilityArtifactService, 'readArtifactContent')
    const app = await buildApp()

    const response = await app.inject({
      method: 'GET',
      url: `/api/capabilities/${CAPABILITY}/artifacts/${ARTIFACT_ID}/content`,
      headers: { 'x-test-role': 'admin' },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json().error.code).toBe('ARTIFACT_REF_MISMATCH')
    expect(JSON.stringify(response.json())).not.toContain(FOREIGN_SOURCE)
    expect(read).not.toHaveBeenCalled()
    await app.close()
  })
})

describe('capability build start, test evidence and lifecycle routes: authorization', () => {
  const memberRequests = [
    {
      method: 'POST' as const,
      url: '/api/capabilities/demands',
      payload: { raw_request: 'find newsletters', start_run: true },
    },
    { method: 'POST' as const, url: `/api/capabilities/demands/${ARTIFACT_ID}/runs`, payload: {} },
    { method: 'GET' as const, url: `/api/capabilities/${CAPABILITY}/tests` },
    { method: 'GET' as const, url: `/api/capabilities/${CAPABILITY}/tests/${ATTEMPT_ID}/logs` },
    {
      method: 'POST' as const,
      url: `/api/capabilities/${CAPABILITY}/side-effects/preview`,
      payload: {},
    },
    {
      method: 'POST' as const,
      url: `/api/capabilities/${CAPABILITY}/side-effects/shadow`,
      payload: {},
    },
    {
      method: 'POST' as const,
      url: `/api/capabilities/${CAPABILITY}/side-effects/verification`,
      payload: {},
    },
  ]

  it.each(memberRequests)('refuses an ordinary member on $method $url', async (request) => {
    const app = await buildApp()

    const response = await app.inject({ ...request, headers: { 'x-test-role': 'user' } })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({
      code: 'WORKSPACE_CAPABILITY_REQUIRED',
      capability: 'workspace.labs.access',
    })
    expect(capabilityDemandService.createDemand).not.toHaveBeenCalled()
    expect(agenticEngineService.createRun).not.toHaveBeenCalled()
    expect(capabilitySandboxService.readSandboxLogs).not.toHaveBeenCalled()
    expect(capabilitySideEffectService.createDryRunPreview).not.toHaveBeenCalled()
    expect(capabilitySideEffectService.recordShadowExecution).not.toHaveBeenCalled()
    expect(capabilitySideEffectService.recordVerification).not.toHaveBeenCalled()
    await app.close()
  })

  it('still lets a member record a demand without starting a build run', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/capabilities/demands',
      headers: { 'x-test-role': 'user' },
      payload: { raw_request: 'find newsletters' },
    })

    expect(response.statusCode).toBe(201)
    expect(capabilityDemandService.createDemand).toHaveBeenCalledOnce()
    expect(agenticEngineService.createRun).not.toHaveBeenCalled()
    await app.close()
  })

  it('lets a tenant admin start a build run from a demand', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/capabilities/demands',
      headers: { 'x-test-role': 'admin' },
      payload: { raw_request: 'find newsletters', start_run: true },
    })

    expect(response.statusCode).toBe(201)
    expect(agenticEngineService.createRun).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT, createdBy: USER_ID, runType: 'capability_build' })
    )
    await app.close()
  })

  it('shows a workspace admin only run diagnostics, without processing or repairing the run', async () => {
    const created_at = new Date('2026-01-01T10:00:00Z')
    const updated_at = new Date('2026-01-01T10:00:03Z')
    const run = { id: ARTIFACT_ID, tenant_id: TENANT, created_by: 'other', created_at, updated_at,
      run_type: 'capability_build', status: 'failed', goal: 'private', memory_context: { text: 'private' },
      outputs_summary: { failure_message: 'private' }, total_cost_microcents: 500 }
    state.tables.agent_runs = [run]
    const app = await buildApp()
    const headers = { 'x-test-role': 'admin' }
    try {
      for (const url of [`/api/agentic/runs/${ARTIFACT_ID}/detail`, `/api/capabilities/runs/${ARTIFACT_ID}/summary`]) {
        const result = await app.inject({ method: 'GET', url, headers })
        expect(result.statusCode).toBe(200)
        const { summary, run: detail } = result.json()
        expect(detail ?? summary).toMatchObject({ content_restricted: true, duration_ms: 3000,
          created_at: created_at.toISOString(), updated_at: updated_at.toISOString(), total_cost_microcents: 500,
          ...(detail ? { id: ARTIFACT_ID, status: 'failed' } : { run_id: ARTIFACT_ID, run_status: 'failed' }) })
        expect(result.body).not.toContain('private')
      }
      expect(capabilityEngineService.repairStaleBuildRun).not.toHaveBeenCalled()
      vi.mocked(agenticEngineService.getRun).mockResolvedValueOnce({ run } as never)
      const request = await app.inject({ method: 'POST', url: `/api/agentic/runs/${ARTIFACT_ID}/process`, headers })
      expect(request.statusCode).toBe(404)
      expect(agenticEngineService.processRunStep).not.toHaveBeenCalled()
      for (const url of [`/api/agentic/runs/${ARTIFACT_ID}/detail`, `/api/capabilities/runs/${ARTIFACT_ID}/summary`]) {
        expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404)
        expect((await app.inject({ method: 'GET', url, headers: { 'x-test-platform-admin': 'true' } })).statusCode).toBe(404)
        expect((await app.inject({ method: 'GET', url, headers: { ...headers, 'x-test-tenant': OTHER_TENANT } })).statusCode).toBe(404)
      }
    } finally {
      await app.close()
    }
  })

  it('does not process a colleague’s run in the same workspace', async () => {
    vi.mocked(agenticEngineService.getRun).mockResolvedValueOnce({
      run: { run_type: 'general', created_by: '30000000-0000-4000-8000-000000000008' },
    } as never)
    const app = await buildApp()
    const result = await app.inject({ method: 'POST', url: `/api/agentic/runs/${ARTIFACT_ID}/process`,
      headers: { 'x-test-role': 'user' } })
    expect(result.statusCode).toBe(404)
    expect(agenticEngineService.processRunStep).not.toHaveBeenCalled()
    await app.close()
  })

  it('refuses a member advancing a capability build run, not other runs', async () => {
    vi.mocked(agenticEngineService.getRun).mockResolvedValueOnce({
      run: { run_type: 'capability_build', created_by: USER_ID },
    } as never)
    const app = await buildApp()

    const refused = await app.inject({
      method: 'POST',
      url: `/api/agentic/runs/${ARTIFACT_ID}/process`,
      headers: { 'x-test-role': 'user' },
    })
    expect(refused.statusCode).toBe(403)
    expect(agenticEngineService.processRunStep).not.toHaveBeenCalled()

    vi.mocked(agenticEngineService.getRun).mockResolvedValueOnce({
      run: { run_type: 'general', created_by: USER_ID },
    } as never)
    const allowed = await app.inject({
      method: 'POST',
      url: `/api/agentic/runs/${ARTIFACT_ID}/process`,
      headers: { 'x-test-role': 'user' },
    })
    expect(allowed.statusCode).toBe(200)
    expect(agenticEngineService.processRunStep).toHaveBeenCalledOnce()
    await app.close()
  })
})
