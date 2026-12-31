import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const USER_ID = '10000000-0000-4000-8000-000000000001'
const TENANT_ID = '20000000-0000-4000-8000-000000000002'
const CONTACT_ID = '30000000-0000-4000-8000-000000000003'
const SECRET = 'PRIVATE-MAIL-SUBJECT-SESSION'

const state = vi.hoisted(() => ({
  additional: {} as Record<string, unknown>,
  updates: [] as Array<Record<string, unknown>>,
}))

vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    request.tenantId = TENANT_ID
    request.user = { id: USER_ID, email: 'test@example.invalid', tenant_id: TENANT_ID }
  },
}))

vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceLabsAccess: async () => undefined,
}))

vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({
    from: () => ({
      select: () => {
        const chain: any = {
          eq: () => chain,
          single: async () => ({
            data: { user_id: USER_ID, additional_preferences: state.additional },
            error: null,
          }),
        }
        return chain
      },
      update: (values: Record<string, unknown>) => {
        state.updates.push(values)
        state.additional = (values.additional_preferences || {}) as Record<string, unknown>
        const chain: any = {
          error: null,
          eq: () => chain,
          select: () => chain,
          single: async () => ({
            data: { additional_preferences: state.additional },
            error: null,
          }),
        }
        return chain
      },
    }),
  }),
}))

import { knowledgeLabRoutes } from './knowledge-lab'

async function app() {
  const instance = Fastify()
  await instance.register(knowledgeLabRoutes)
  return instance
}

beforeEach(() => {
  state.updates = []
  state.additional = {}
})

describe('Knowledge Lab session mail-scope cleanup', () => {
  it('GET strips and persistently rewrites legacy preview payloads', async () => {
    state.additional = {
      unrelated: 'keep-me',
      knowledge_lab_session: {
        selected_contact_id: CONTACT_ID,
        active_mode: 'rollups',
        source_lab: {
          loaded_source_recipe_id: null,
          source_state: { source_groups: { linked_tasks: 'supporting' } },
          source_preview: { simulated_inventory: { mail: SECRET } },
        },
        rollup_lab: {
          recipe_type: 'general',
          source_mode: 'simulated',
          loaded_recipe_ids: { general: null, latest_status: null },
          recipe_state: {},
          preview_a: { general: { mail: SECRET } },
          preview_b: { general: { mail: SECRET } },
        },
      },
    }
    const instance = await app()
    const response = await instance.inject({ method: 'GET', url: '/api/knowledge-lab/session' })
    await instance.close()

    expect(response.statusCode).toBe(200)
    expect(response.body).not.toContain(SECRET)
    expect(response.body).not.toContain('source_preview')
    expect(response.body).not.toContain('preview_a')
    expect(response.body).not.toContain('preview_b')
    expect(state.updates).toHaveLength(1)
    expect(JSON.stringify(state.additional)).not.toContain(SECRET)
    expect(state.additional.unrelated).toBe('keep-me')
  })

  it('PUT rejects preview fields from persistence even when a legacy client still sends them', async () => {
    const instance = await app()
    const response = await instance.inject({
      method: 'PUT',
      url: '/api/knowledge-lab/session',
      payload: {
        selected_contact_id: CONTACT_ID,
        active_mode: 'sources',
        source_lab: {
          loaded_source_recipe_id: null,
          source_state: { source_groups: { linked_tasks: 'supporting' } },
          source_preview: { mail: SECRET },
        },
        rollup_lab: {
          recipe_type: 'general',
          source_mode: 'live',
          preview_a: { mail: SECRET },
          preview_b: { mail: SECRET },
        },
      },
    })
    await instance.close()

    expect(response.statusCode).toBe(200)
    expect(JSON.stringify(state.additional)).not.toContain(SECRET)
    expect(response.body).not.toContain(SECRET)
  })
})
