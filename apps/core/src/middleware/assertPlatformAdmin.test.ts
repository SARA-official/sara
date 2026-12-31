import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'

import {
  PLATFORM_GATE_ADMIN_DENIAL,
  PLATFORM_GATE_CODED_DENIAL,
  PLATFORM_GATE_OPERATOR_DENIAL,
  PLATFORM_GATE_UNAUTHENTICATED,
  assertPlatformAdmin,
  requirePlatformOperatorHook,
} from './auth'

/**
 * M0 Scope B: six route files hand-rolled this privilege check with slightly different response
 * bodies. These tests pin the contracts the six copies had, so the consolidation is provably
 * behaviour-preserving on the wire — and pin the one deliberate change, the no-store header.
 */

interface ReplyRecord {
  status?: number
  body?: unknown
  headers: Record<string, string>
}

function replyStub(): { reply: FastifyReply; sent: ReplyRecord } {
  const sent: ReplyRecord = { headers: {} }
  const reply = {
    status(code: number) {
      sent.status = code
      return this
    },
    send(body: unknown) {
      sent.body = body
      return this
    },
    header(name: string, value: string) {
      sent.headers[name.toLowerCase()] = value
      return this
    },
  }
  return { reply: reply as unknown as FastifyReply, sent }
}

function requestWith(user: unknown): FastifyRequest {
  return { user } as unknown as FastifyRequest
}

const platformAdmin = { id: 'u1', is_platform_admin: true }
const tenantUser = { id: 'u2', is_platform_admin: false }

describe('assertPlatformAdmin', () => {
  it('admits a platform admin and sends nothing', () => {
    const { reply, sent } = replyStub()
    expect(assertPlatformAdmin(requestWith(platformAdmin), reply)).toBe(true)
    expect(sent.status).toBeUndefined()
    expect(sent.body).toBeUndefined()
  })

  it('denies a tenant user with 403 and the default admin body', () => {
    const { reply, sent } = replyStub()
    expect(assertPlatformAdmin(requestWith(tenantUser), reply)).toBe(false)
    expect(sent.status).toBe(403)
    expect(sent.body).toEqual(PLATFORM_GATE_ADMIN_DENIAL)
  })

  it('marks every response no-store, including the admitted one', () => {
    const admitted = replyStub()
    assertPlatformAdmin(requestWith(platformAdmin), admitted.reply)
    expect(admitted.sent.headers['cache-control']).toContain('no-store')

    const denied = replyStub()
    assertPlatformAdmin(requestWith(tenantUser), denied.reply)
    expect(denied.sent.headers['cache-control']).toContain('no-store')
  })

  describe('the contract the four requirePlatformOperator copies had', () => {
    const options = {
      denial: PLATFORM_GATE_ADMIN_DENIAL,
      unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
    }

    it('answers 401 when no user is authenticated', () => {
      const { reply, sent } = replyStub()
      expect(assertPlatformAdmin(requestWith(undefined), reply, options)).toBe(false)
      expect(sent.status).toBe(401)
      expect(sent.body).toEqual({ error: 'Unauthorized' })
    })

    it('answers 403 for an authenticated non-admin', () => {
      const { reply, sent } = replyStub()
      expect(assertPlatformAdmin(requestWith(tenantUser), reply, options)).toBe(false)
      expect(sent.status).toBe(403)
      expect(sent.body).toEqual({ error: 'Forbidden - platform admin required' })
    })

    it('keeps the distinct operator wording processes.ts used', () => {
      const { reply, sent } = replyStub()
      assertPlatformAdmin(requestWith(tenantUser), reply, {
        denial: PLATFORM_GATE_OPERATOR_DENIAL,
        unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
      })
      expect(sent.body).toEqual({ error: 'Forbidden - platform operator required' })
    })
  })

  describe('the contract the two Review Center copies had', () => {
    const options = { denial: PLATFORM_GATE_CODED_DENIAL }

    it('answers the coded envelope on denial', () => {
      const { reply, sent } = replyStub()
      expect(assertPlatformAdmin(requestWith(tenantUser), reply, options)).toBe(false)
      expect(sent.status).toBe(403)
      expect(sent.body).toEqual({
        error: { code: 'FORBIDDEN', message: 'Platform administrator permission is required.' },
      })
    })

    it('does not gain a 401 branch: an absent user is a 403, as before', () => {
      const { reply, sent } = replyStub()
      expect(assertPlatformAdmin(requestWith(undefined), reply, options)).toBe(false)
      expect(sent.status).toBe(403)
      expect(sent.body).toEqual(PLATFORM_GATE_CODED_DENIAL)
    })
  })

  describe('requirePlatformOperatorHook (the preHandler form)', () => {
    it('admits a platform admin and returns nothing, so the chain continues', async () => {
      const { reply, sent } = replyStub()
      const result = await requirePlatformOperatorHook(requestWith(platformAdmin), reply)
      expect(result).toBeUndefined()
      expect(sent.status).toBeUndefined()
    })

    it('answers the operator wording the recovery routes had, and halts the chain', async () => {
      const { reply, sent } = replyStub()
      const result = await requirePlatformOperatorHook(requestWith(tenantUser), reply)
      // Returning the reply is what tells Fastify the request is already answered.
      expect(result).toBe(reply)
      expect(sent.status).toBe(403)
      expect(sent.body).toEqual({ error: 'Forbidden - platform operator required' })
    })

    it('answers 401 for an unauthenticated request, as the in-handler gate did', async () => {
      const { reply, sent } = replyStub()
      await requirePlatformOperatorHook(requestWith(undefined), reply)
      expect(sent.status).toBe(401)
      expect(sent.body).toEqual({ error: 'Unauthorized' })
    })
  })

  it('treats a user without the flag as not privileged', () => {
    const { reply, sent } = replyStub()
    expect(assertPlatformAdmin(requestWith({ id: 'u3' }), reply)).toBe(false)
    expect(sent.status).toBe(403)
  })
})
