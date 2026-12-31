import type { FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'
import { buildRuntimeProfileMutationAuditContext, profileInputSchema, profilePatchSchema } from './ai-runtime-profiles'

describe('ai runtime profile route schemas', () => {
  it('preserves PATCH omissions while retaining create defaults', () => {
    const modelChange = { provider: 'deepseek', model: 'deepseek-v4-pro', protocol: 'deepseek_chat_completions' }
    expect(profilePatchSchema.parse(modelChange)).toEqual(modelChange)
    expect(profilePatchSchema.parse({})).toEqual({})
    expect(profileInputSchema.parse({ ...modelChange, profile_key: 'test', label: 'Test' })).toMatchObject({
      is_enabled: true, response_format: {}, reasoning_enabled: false, thinking_enabled: false,
      thinking_config: {}, tool_mode: 'auto', runtime_flags: {},
    })
  })

  it('coerces nullable numeric profile patch fields from form-style strings', () => {
    const parsed = profilePatchSchema.parse({
      max_tokens: '4096',
      temperature: '0.3',
      top_p: '0.8',
      presence_penalty: '-0.5',
      frequency_penalty: '',
    })

    expect(parsed).toMatchObject({
      max_tokens: 4096,
      temperature: 0.3,
      top_p: 0.8,
      presence_penalty: -0.5,
      frequency_penalty: null,
    })
  })

  it('rejects invalid numeric profile patch fields', () => {
    expect(() => profilePatchSchema.parse({ temperature: 'warm' })).toThrow()
  })

  it('builds mutation audit identity only from authenticated request context', () => {
    const request = {
      id: 'server-request-id',
      requestCorrelationId: 'server-correlation-id',
      traceId: 'server-trace-id',
      user: {
        id: 'server-actor-id',
        email: 'actor@example.invalid',
      },
      body: {
        actorUserId: 'client-spoofed-actor',
        requestId: 'client-spoofed-request',
        tenantId: 'client-spoofed-tenant',
      },
    } as unknown as FastifyRequest

    expect(buildRuntimeProfileMutationAuditContext(request, 'ai_runtime_profile_update')).toEqual({
      actorUserId: 'server-actor-id',
      requestId: 'server-request-id',
      reason: 'ai_runtime_profile_update',
    })
  })
})
