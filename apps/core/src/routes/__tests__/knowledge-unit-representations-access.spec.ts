/**
 * Role/RLS matrix for the representation-inspection surface (`AU5 C13-b2`).
 *
 * The panel lives inside `/operations/knowledge`, which is mounted behind `AuthGuard` only, while
 * this route is manager-gated exactly like the b1 trace routes. An ordinary member therefore sees a
 * legitimate 403 on the representation section of a page that otherwise loads, and that is the
 * behaviour pinned here: the deny is a product state, not a guard to widen later.
 *
 * Cross-tenant invisibility is a route decision, not a guard decision, and is pinned where the
 * route can be exercised: `knowledge-unit-representations-seam.spec.ts` ("answers unknown for a
 * Unit of another tenant and for a Unit of nobody, with the same words").
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import { requireWorkspaceAiRuntimeManage } from '../../middleware/settingsCapabilities'
import { KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT } from '../../services/KnowledgeRetrievalTracePresentationService'

const KNOWLEDGE_ROUTES = readFileSync(join(__dirname, '..', 'knowledge.ts'), 'utf8')
const ROUTE = '/api/knowledge/units/:unitId/representations'

function preHandlerFor(route: string): string {
  const start = KNOWLEDGE_ROUTES.indexOf(`'${route}',`)
  expect(start).toBeGreaterThanOrEqual(0)
  const handlerStart = KNOWLEDGE_ROUTES.indexOf('async (request', start)
  expect(handlerStart).toBeGreaterThan(start)
  return KNOWLEDGE_ROUTES.slice(start, handlerStart)
}

/** The guard logs a denial; a bare object has no logger, so the matrix supplies a silent one. */
function fakeLog() {
  return { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }
}

interface MatrixResult {
  status: number | null
  body: unknown
}

async function runGuard(request: Partial<FastifyRequest>): Promise<MatrixResult> {
  const result: MatrixResult = { status: null, body: null }
  const send = vi.fn((body: unknown) => {
    result.body = body
  })
  const status = vi.fn((code: number) => {
    result.status = code
    return { send }
  })
  const reply = { status, header: vi.fn() } as unknown as FastifyReply
  await requireWorkspaceAiRuntimeManage(request as FastifyRequest, reply)
  return result
}

function actor(input: {
  tenantRole?: 'member' | 'admin'
  isPlatformAdmin?: boolean
}): Partial<FastifyRequest> {
  return {
    tenantId: 'tenant-a',
    tenantRole: input.tenantRole,
    isPlatformAdmin: input.isPlatformAdmin ?? false,
    user: {
      id: 'user-a',
      tenant_id: 'tenant-a',
      tenant_role: input.tenantRole,
      role: input.tenantRole,
      is_platform_admin: input.isPlatformAdmin ?? false,
    },
    headers: {},
    log: fakeLog(),
  } as unknown as Partial<FastifyRequest>
}

describe('AU5 C13-b2 representation inspection access matrix', () => {
  it('guards the route with authentication and workspace AI management, like the trace routes', () => {
    expect(preHandlerFor(ROUTE)).toContain(
      'preHandler: [requireAuth, requireWorkspaceAiRuntimeManage]'
    )
    expect(preHandlerFor('/api/knowledge/traces')).toContain(
      'preHandler: [requireAuth, requireWorkspaceAiRuntimeManage]'
    )
  })

  it('answers an unauthenticated request 401 and never reaches the projection', async () => {
    const result = await runGuard({
      headers: {},
      log: fakeLog(),
    } as unknown as Partial<FastifyRequest>)
    expect(result.status).toBe(401)
  })

  it('answers an authenticated ordinary member 403 with a named capability', async () => {
    const result = await runGuard(actor({ tenantRole: 'member' }))
    expect(result.status).toBe(403)
    expect(result.body).toEqual({
      error: 'Workspace capability required',
      code: 'WORKSPACE_CAPABILITY_REQUIRED',
      capability: 'workspace.ai_runtime.manage',
    })
  })

  it('lets a workspace manager through to the handler', async () => {
    const result = await runGuard(actor({ tenantRole: 'admin' }))
    expect(result.status).toBeNull()
  })

  it('lets a platform admin through to the handler', async () => {
    const result = await runGuard(actor({ tenantRole: 'member', isPlatformAdmin: true }))
    expect(result.status).toBeNull()
  })

  it('answers an authenticated actor without an active tenant 400, never 200', async () => {
    const result = await runGuard({
      headers: {},
      log: fakeLog(),
      user: { id: 'user-a' },
    } as unknown as Partial<FastifyRequest>)
    expect(result.status).toBe(400)
  })

  it('reads the tenant off the request and never off the path', () => {
    const handler = KNOWLEDGE_ROUTES.slice(
      KNOWLEDGE_ROUTES.indexOf(`'${ROUTE}',`),
      KNOWLEDGE_ROUTES.indexOf('Failed to inspect unit representations')
    )
    expect(handler).toContain('request.user?.tenant_id || request.tenantId')
    // Every read the handler issues is bound to that tenant.
    expect(handler).toContain("'tenant_id', '=', tenantId")
    expect(handler).toContain('tenant_id: tenantId')
  })

  it('keeps the declared access contract at workspace-manager, deny-for-member', () => {
    expect(KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.minimum_authority).toBe(
      'workspace_manager'
    )
    expect(KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.ordinary_member_access).toBe(
      'deny'
    )
    expect(KNOWLEDGE_UNIT_REPRESENTATION_PRODUCT_ACCESS_CONTRACT.artifact_preview_authority).toBe(
      'workspace_manager'
    )
  })
})
