import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'
import { requireWorkspaceAiRuntimeManage } from '../middleware/settingsCapabilities'

function source(file: string): string {
  return readFileSync(join(__dirname, file), 'utf8')
}

function routeSource(sourceText: string, route: string, occurrence = 0): string {
  let routeStart = -1
  for (let index = 0; index <= occurrence; index += 1) {
    routeStart = sourceText.indexOf(`'${route}'`, routeStart + 1)
  }
  expect(routeStart).toBeGreaterThanOrEqual(0)

  const handlerStart = sourceText.indexOf('async (request', routeStart)
  expect(handlerStart).toBeGreaterThan(routeStart)

  return sourceText.slice(routeStart, handlerStart)
}

describe('AU4 Wave-0 knowledge mutation authorization contracts', () => {
  it('keeps source-admission reads authenticated and mutations behind workspace AI management', () => {
    const settingsRoutes = source('settings-semantic-memory.ts')
    const path = '/api/settings/semantic-memory/source-admission'

    expect(routeSource(settingsRoutes, path, 0)).toContain('preHandler: [options.readGuard]')
    expect(routeSource(settingsRoutes, path, 1)).toContain(
      'preHandler: [options.mutationGuard, requireWorkspaceAiRuntimeManage]'
    )
  })

  it('requires authentication and workspace AI management before every Knowledge mutation', () => {
    const knowledgeRoutes = source('knowledge.ts')
    const routes = [
      '/api/knowledge/jobs/:id/cancel',
      '/api/knowledge/entity/:entityType/:entityId/detail-embeddings',
      '/api/knowledge/entity/:entityType/:entityId/refresh',
      '/api/knowledge/backfill',
    ]

    // The guard must come from the capability middleware, not from a local re-implementation. The
    // assertion is on the import *binding* rather than on one exact line of formatting: since AU5
    // C13-b2 the same module also supplies `workspaceCapabilityGranted`, which makes the import a
    // multi-line specifier list. Widening the spelling does not widen what is required -- the
    // symbol and its module are still both pinned, and each route's preHandler is checked below.
    expect(knowledgeRoutes).toMatch(
      /import\s*\{[^}]*\brequireWorkspaceAiRuntimeManage\b[^}]*\}\s*from\s*'\.\.\/middleware\/settingsCapabilities'/u
    )
    for (const route of routes) {
      expect(routeSource(knowledgeRoutes, route)).toContain(
        'preHandler: [requireAuth, requireWorkspaceAiRuntimeManage]'
      )
    }
  })

  it('requires authentication and workspace AI management before prepared-object backfill', () => {
    const preparedObjectRoutes = source('prepared-objects.ts')

    expect(routeSource(preparedObjectRoutes, '/api/prepared-objects/backfill')).toContain(
      'preHandler: [requireAuth, requireWorkspaceAiRuntimeManage]'
    )
  })

  it('fails closed on legacy retrieval traces that have no actor ownership', () => {
    const knowledgeRoutes = source('knowledge.ts')

    expect(routeSource(knowledgeRoutes, '/api/knowledge/traces/:id')).toContain(
      'preHandler: [requireAuth, requireWorkspaceAiRuntimeManage]'
    )
    expect(knowledgeRoutes).toContain(
      'reply.status(200).send(presentKnowledgeRetrievalTrace(trace))'
    )
    expect(knowledgeRoutes).not.toContain('reply.status(200).send(trace)')
  })

  it('denies an authenticated ordinary member at the shared pre-handler boundary', async () => {
    const request = {
      tenantId: 'tenant-a',
      tenantRole: 'member',
      user: {
        id: 'member-a',
        tenant_id: 'tenant-a',
        tenant_role: 'member',
        role: 'member',
      },
    } as unknown as FastifyRequest
    const send = vi.fn()
    const status = vi.fn(() => ({ send }))
    const header = vi.fn()
    const reply = { status, header } as unknown as FastifyReply

    await requireWorkspaceAiRuntimeManage(request, reply)

    expect(status).toHaveBeenCalledWith(403)
    expect(send).toHaveBeenCalledWith({
      error: 'Workspace capability required',
      code: 'WORKSPACE_CAPABILITY_REQUIRED',
      capability: 'workspace.ai_runtime.manage',
    })
    expect(header).toHaveBeenCalledWith('Cache-Control', 'private, no-store')
  })
})
