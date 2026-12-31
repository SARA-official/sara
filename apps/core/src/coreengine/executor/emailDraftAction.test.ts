import { beforeEach, describe, expect, it, vi } from 'vitest'
const state = vi.hoisted(() => {
  class DraftError extends Error {
    constructor(
      readonly code: string,
      readonly statusCode: number,
      message: string,
      readonly details?: Record<string, unknown>
    ) {
      super(message)
    }
  }
  return { create: vi.fn(), DraftError }
})
vi.mock('../../services/outbound/drafts/OutboundDraftService', () => ({
  outboundDraftService: { createInMailbox: state.create },
  DraftError: state.DraftError,
}))
import { executeEmailDraftCreate } from './emailDraftAction'
import { DraftError } from '../../services/outbound/drafts/OutboundDraftService'
import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'
import { DEFAULT_POLICY_MATRIX } from '../policy/policyMatrix'
import type { ResolvedCoreContext } from '../types'

const USER = '11111111-1111-4111-8111-111111111111'
const TENANT = '22222222-2222-4222-8222-222222222222'
const REQUEST = '33333333-3333-4333-8333-333333333333'
const context: ResolvedCoreContext = {
  tenant_id: TENANT,
  hat_id: 'hat',
  actor: { type: 'user', id: USER },
  principal: { type: 'human', id: USER },
}
const action = {
  type: 'email.draft.create' as const,
  payload: { request_id: REQUEST, body_text: 'Abnahme' },
}
const input = { context, action, source: 'chat', lane: 'execution', idempotencyKey: 'durable-step' }
describe('CoreEngine email.draft.create', () => {
  beforeEach(() => {
    state.create.mockReset()
  })
  it('9.8 retains the canonical existing-draft refusal for the B executor without a provider receipt', async () => {
    state.create.mockRejectedValue(new state.DraftError('PROACTIVE_THREAD_DRAFT_EXISTS', 409,
      'An unsent draft already exists.', { existing_draft_id: REQUEST, thread_id: TENANT, ignored: 'not forwarded' }))
    const observed = await executeEmailDraftCreate(input)
    expect(observed).toMatchObject({ state: 'refused', sent: false,
      error: { code: 'PROACTIVE_THREAD_DRAFT_EXISTS', existing_draft_id: REQUEST, thread_id: TENANT } })
    expect('error' in observed && observed.error).not.toHaveProperty('ignored')
    expect(observed).not.toHaveProperty('provider_draft')
  })
  it('parses and plans the existing typed draft contract', () => {
    const intent = coreIntentSchema.parse({ intent: action.type, payload: action.payload })
    expect(buildPlanFromIntent(intent).actions).toEqual([action])
    expect(DEFAULT_POLICY_MATRIX[action.type]).toBe('instant')
    expect(
      coreIntentSchema.safeParse({
        intent: action.type,
        payload: { ...action.payload, tenant_id: TENANT },
      }).success
    ).toBe(false)
  })
  it.each(['reply_mailbox', 'stored_default', 'only_draft_capable_account'] as const)(
    'binds the durable owner and preserves the %s account selection reason',
    async (accountSelectionReason) => {
      state.create.mockResolvedValue({
        state: 'created',
        draft: { id: 'draft', subject: 'Abnahme' },
        provider_draft: { id: 'native', provider: 'google' },
        account_selection_reason: accountSelectionReason,
      })
      const observed = await executeEmailDraftCreate(input)
      expect(state.create).toHaveBeenCalledWith({ tenantId: TENANT, userId: USER }, action.payload)
      expect(observed).toMatchObject({
        state: 'created',
        sent: false,
        provider_draft: { id: 'native' },
        account_selection_reason: accountSelectionReason,
      })
    }
  )
  it('denies autonomous, non-execution, missing-identity, and mismatched actors before provider work', async () => {
    for (const overrides of [
      { source: 'heartbeat' },
      { lane: 'reasoning' },
      { idempotencyKey: undefined },
      { context: { ...context, actor: { type: 'user' as const, id: 'foreign' } } },
      { context: { ...context, principal: { type: 'agent' as const, id: 'agent' } } },
    ])
      await expect(executeEmailDraftCreate({ ...input, ...overrides })).rejects.toMatchObject({
        code: 'POLICY_VIOLATION',
      })
    expect(state.create).not.toHaveBeenCalled()
  })
  it('keeps mailbox denial and an account clarification typed, without claiming a draft', async () => {
    state.create.mockRejectedValue(
      new state.DraftError('MAIL_DRAFT_ACCOUNT_REQUIRED', 409, 'Choose an account', {
        accounts: [
          { id: 'own', email: 'owner@example.com', provider: 'google' },
          { id: 'other', email: 'other@example.com', provider: 'microsoft' },
        ],
      })
    )
    const observed = await executeEmailDraftCreate(input)
    expect(observed).toMatchObject({
      state: 'refused',
      sent: false,
      error: {
        code: 'MAIL_DRAFT_ACCOUNT_REQUIRED',
        accounts: [
          { id: 'own', email: 'owner@example.com', provider: 'google' },
          { id: 'other', email: 'other@example.com', provider: 'microsoft' },
        ],
      },
    })
    expect(observed).not.toHaveProperty('provider_draft')
  })
  it('forwards the no-capable-account route and allowlisted reason without account choices', async () => {
    state.create.mockRejectedValue(
      new state.DraftError(
        'MAIL_DRAFT_NO_CAPABLE_ACCOUNT',
        409,
        'Kein verbundenes Konto kann E-Mail-Entwürfe erstellen.',
        {
          reason: 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY',
          settings_path: '/settings/integrations#your-accounts',
          accounts: [{ id: 'must-not-forward', email: 'owner@example.com', provider: 'google' }],
        }
      )
    )

    const observed = await executeEmailDraftCreate(input)
    const error = 'error' in observed ? observed.error : undefined
    expect(observed.state).toBe('refused')
    expect(error).toMatchObject({
      code: 'MAIL_DRAFT_NO_CAPABLE_ACCOUNT',
      status: 409,
      reason: 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY',
      settings_path: '/settings/integrations#your-accounts',
    })
    expect(error).not.toHaveProperty('accounts')
    expect(observed).not.toHaveProperty('provider_draft')
  })
  it('strips unallowlisted reason and noncanonical settings path from refusals', async () => {
    state.create.mockRejectedValue(
      new state.DraftError('PROVIDER_REJECTED', 409, 'Provider refused the draft.', {
        reason: 'RAW_PROVIDER_DETAIL',
        settings_path: 'https://attacker.example/path',
        cause: 'secret detail',
        accounts: [{ id: 'not-a-choice', email: 'owner@example.com', provider: 'google' }],
      })
    )

    const observed = await executeEmailDraftCreate(input)
    const error = 'error' in observed ? observed.error : undefined
    expect(error).not.toHaveProperty('reason')
    expect(error).not.toHaveProperty('settings_path')
    expect(error).not.toHaveProperty('accounts')
    expect(JSON.stringify(observed)).not.toContain('RAW_PROVIDER_DETAIL')
    expect(JSON.stringify(observed)).not.toContain('attacker.example')
    expect(JSON.stringify(observed)).not.toContain('secret detail')
  })
  it('keeps a foreign reply refusal safe and typed', async () => {
    const refusal = new DraftError('REPLY_TARGET_UNAVAILABLE', 403, 'Reply unavailable', {
      unsafe: 'secret',
    })
    expect(refusal).toBeInstanceOf(DraftError)
    state.create.mockRejectedValue(refusal)
    const refused = await executeEmailDraftCreate(input)
    expect(refused).toMatchObject({ state: 'refused', error: { code: 'REPLY_TARGET_UNAVAILABLE' } })
    expect(refused).not.toHaveProperty('error.unsafe')
  })
})
