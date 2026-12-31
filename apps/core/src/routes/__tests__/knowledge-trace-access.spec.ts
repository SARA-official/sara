/**
 * Role/RLS matrix for the redacted retrieval-trace surface (`AU5 C13-b1`, gate G6).
 *
 * `/operations/knowledge` is mounted behind `AuthGuard` only, while both trace routes are
 * manager-gated. An ordinary member therefore sees a *legitimate* 403 on the trace panel inside a
 * page that otherwise loads, and that is the behaviour this file pins: the deny is a product state,
 * not a bug to be softened later by widening the guard.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

import { requireWorkspaceAiRuntimeManage } from '../../middleware/settingsCapabilities'
import { KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_ACCESS_CONTRACT } from '../../services/KnowledgeRetrievalTracePresentationService'

const KNOWLEDGE_ROUTES = readFileSync(join(__dirname, '..', 'knowledge.ts'), 'utf8')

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

describe('AU5 C13-b1 redacted retrieval-trace access matrix', () => {
  it('guards both trace routes with authentication and workspace AI management', () => {
    expect(preHandlerFor('/api/knowledge/traces')).toContain(
      'preHandler: [requireAuth, requireWorkspaceAiRuntimeManage]'
    )
    expect(preHandlerFor('/api/knowledge/traces/:id')).toContain(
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

  it('keeps the declared access contract at workspace-manager, deny-for-member', () => {
    expect(KNOWLEDGE_RETRIEVAL_TRACE_PRODUCT_ACCESS_CONTRACT).toEqual({
      legacy_trace_actor_visibility_bound: false,
      minimum_authority: 'workspace_manager',
      ordinary_member_access: 'deny',
    })
  })
})
