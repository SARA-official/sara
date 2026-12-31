import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ execute: vi.fn(), bindings: vi.fn() }))
vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: state.execute } }))
vi.mock('../../../../services/ProactivePolicy', async original => ({
  ...(await original<typeof import('../../../../services/ProactivePolicy')>()),
  readProactiveOperationBindings: state.bindings,
  proactiveOperationRefusal: async () => null,
}))
// These tests own the canonical unsent-draft/receipt boundary. The independent mail writer is
// exercised separately; preserve these fixtures while keeping real model/mailbox I/O inert.
vi.mock('../../sources/mail-compose/compose', () => ({
  previewMailCompose: vi.fn(async (input: { intent: string; subject?: string }) => ({
    subject: input.subject, body_text: input.intent, workload: 'mail.compose', model: 'fixture',
    prompt_id: 'fixture', trace_id: 'fixture', formality_source: 'proposal',
    evidence: { examples: [], sample_scope: 'owner_across_recipients' },
    thread_grounding: { reference_warnings: [], intent_corrections: [] },
  })),
}))
// Only persistence/policy ports are inert; the production executor normalization, strict
// schema gate, result wrapper and draft handler below all execute unchanged.
vi.mock('./principalMailExposure', () => ({
  principalMailRefusal: vi.fn(async () => null),
  recordForeignContentTaint: vi.fn(async () => undefined),
  recordPrincipalMailRead: vi.fn(),
  withPrincipalMailOutputAudit: async (_input: unknown, _db: unknown, run: () => Promise<unknown>) => run(),
}))
vi.mock('./agentContentProof', () => ({
  withContentProof: async (_input: unknown, _db: unknown, run: () => Promise<unknown>) => run(),
}))
import { executeCanonicalAgentTool } from './index'
import { executeCanonicalAgentEmailDraftTool, emailDraftRequestId } from './emailDraftTools'
import { canonicalAgentToolRegistryEntries } from '../registry'
import { canonicalAgentToolSchemas } from '..'
import { isMutatingTool } from '../../runtime/loopToolSupport'
import type { CanonicalAgentExecutorContext } from './shared'

const ACCOUNT = '44444444-4444-4444-8444-444444444444'
const input: CanonicalAgentExecutorContext['input'] = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
  agentId: '33333333-3333-4333-8333-333333333333',
  toolName: 'email_draft_create',
  payload: {},
  runtime: { sessionId: 'session', runId: 'run', stepId: 'step', toolCallId: 'provider-call' },
}
const payload = {
  body_text: 'Bitte um Rückmeldung.',
  subject: 'Abnahme',
  to_addrs: [{ email: 'test@example.com' }],
}
function ctx(
  overrides: Partial<typeof input> = {},
  data: Record<string, unknown> = payload
): CanonicalAgentExecutorContext {
  return {
    input: { ...input, ...overrides },
    db: {} as CanonicalAgentExecutorContext['db'],
    parsed: { data },
  }
}
function result(output: Record<string, unknown>) {
  return {
    status: 'success',
    action_log_id: 'audit',
    execution: { status: 'success' },
    data: [{ type: 'email.draft.create.result', ...output }],
  }
}

describe('email_draft_create canonical owner', () => {
  beforeEach(() => {
    state.execute.mockReset()
    state.bindings.mockReset().mockResolvedValue([])
  })
  it('advertises the real schema and chat-only mutating CoreEngine owner', () => {
    const tool = canonicalAgentToolRegistryEntries.find(
      (entry) => entry.name === 'email_draft_create'
    )!
    expect(tool.scopes).toEqual(['chat'])
    expect(tool.coreEngineIntent).toBe('email.draft.create')
    expect(tool.metadata.side_effects).toBe(true)
    expect(isMutatingTool('email_draft_create')).toBe(true)
    expect(tool.inputSchema.properties).toHaveProperty('reply_message_id')
    expect(tool.inputSchema.properties).toHaveProperty('source_account_id')
    expect(canonicalAgentToolSchemas.email_draft_create.shape.body_text.description)
      .toContain('the complete finished email for a new draft or a revision')
    expect(
      canonicalAgentToolSchemas.email_draft_create.shape.source_account_id.description
    ).toContain('actual stored mail default')
    const replyTool = canonicalAgentToolRegistryEntries.find(
      (entry) => entry.name === 'chat_message_create'
    )!
    expect(replyTool.inputSchema.properties).toHaveProperty('response_choices')
    expect(
      canonicalAgentToolSchemas.chat_message_create.safeParse({
        content: 'Von welchem Konto?',
        response_choices: [{ label: 'Google', value: `source_account_id=${ACCOUNT}` }],
      }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.email_draft_create.safeParse({ ...payload, tenant_id: 'foreign' })
        .success
    ).toBe(false)
    expect(
      canonicalAgentToolSchemas.email_draft_create.safeParse({ ...payload, send: true }).success
    ).toBe(false)
  })
  it.each(['reply_mailbox', 'stored_default', 'only_draft_capable_account'] as const)(
    'executes an unsent draft and forwards the %s reason under server-owned attribution',
    async (accountSelectionReason) => {
      state.execute.mockResolvedValue(
        result({
          state: 'created',
          draft_id: 'draft',
          subject: 'Abnahme',
          account_selection_reason: accountSelectionReason,
          provider_draft: {
            id: 'native',
            provider: 'google',
            account_id: ACCOUNT,
            account_email: 'owner@example.com',
          },
        })
      )
      const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
      expect(observed.sent).toBe(false)
      expect(observed.provider_draft.id).toBe('native')
      expect(observed.account_selection_reason).toBe(accountSelectionReason)
      expect(observed.account_selection_guidance).toEqual({
        source: 'account_selection_reason',
        unknown: 'do_not_claim_default',
        offer_other_accounts: false,
      })
      expect(state.execute).toHaveBeenCalledWith(
        expect.objectContaining({
          tenant_id: input.tenantId,
          actor: { type: 'user', id: input.userId },
          principal_type: 'human',
          principal_id: input.userId,
          raw_intent: {
            intent: 'email.draft.create',
            payload: { ...payload, body_html: '<p>Bitte um Rückmeldung.</p>', request_id: emailDraftRequestId(input) },
          },
        }),
        expect.objectContaining({
          authenticatedTenantId: input.tenantId,
          authenticatedUserId: input.userId,
          actorContext: expect.objectContaining({
            actorType: 'ai_employee',
            actorId: input.agentId,
          }),
        })
      )
    }
  )
  it('normalizes the actual argument shape before the unsent intent and discloses the ignored input reason', async () => {
    state.execute.mockResolvedValue(result({
      state: 'created', draft_id: 'draft', account_selection_reason: 'stored_default',
      provider_draft: {id: 'native', provider: 'google', account_id: ACCOUNT, account_email: 'owner@example.com'},
    }))
    const raw = {to: 'test@example.com', subject: payload.subject, body_text: payload.body_text,
      account_selection_reason: 'model rationale', status_message: 'I am creating the draft.'}
    const observed = JSON.parse(await executeCanonicalAgentTool({...input, payload: raw}, {} as any))
    expect(observed.sent).toBe(false)
    expect(observed.account_selection_reason).toBe('stored_default')
    expect(observed.argument_repairs).toEqual([
      { kind: 'email_draft_output_field_ignored', detail: 'angepasst: Die mitgelieferte Kontobegründung wurde ignoriert; die Absenderwahl und ihre Begründung bestimmt ausschließlich der Server.' },
      { kind: 'email_draft_recipient_alias', detail: 'angepasst: Die einzelne Empfängeradresse wurde in die deklarierte Empfängerform übernommen; die Empfängerprüfung bleibt aktiv.' },
    ])
    expect(JSON.stringify(observed)).not.toContain('model rationale')
    expect(state.execute).toHaveBeenCalledTimes(1)
    expect(state.execute.mock.calls[0]?.[0].raw_intent).toEqual({intent: 'email.draft.create', payload: {...payload, request_id: emailDraftRequestId(input)}})
    expect(raw).toHaveProperty('to', 'test@example.com')
  })
  it('maps a string body into the canonical unsent intent and discloses the repair', async () => {
    state.execute.mockResolvedValue(result({
      state: 'created', draft_id: 'draft', account_selection_reason: 'stored_default',
      provider_draft: {id: 'native', provider: 'google', account_id: ACCOUNT, account_email: 'owner@example.com'},
    }))
    const body = '  Synthetic draft body.\n\n<p>Preserve &amp; exactly.</p>  '
    const raw = {to_addrs: [{email: 'test@example.com'}], subject: 'Synthetic subject', body}
    const observed = JSON.parse(await executeCanonicalAgentTool({...input, payload: raw}, {} as any))
    expect(observed.sent).toBe(false)
    expect(observed.argument_repairs).toEqual([expect.objectContaining({kind: 'email_draft_body_alias'})])
    expect(JSON.stringify(observed.argument_repairs)).not.toContain(body)
    expect(state.execute).toHaveBeenCalledTimes(1)
    expect(state.execute.mock.calls[0]?.[0].raw_intent).toEqual({
      intent: 'email.draft.create',
      payload: {
        to_addrs: raw.to_addrs,
        subject: raw.subject,
        body_text: body,
        request_id: emailDraftRequestId(input),
      },
    })
    expect(raw).toHaveProperty('body', body)
  })
  it.each([
    {body: 'Synthetic first body.', body_text: 'Synthetic second body.', diagnostic: 'body and body_text: received conflicting values'},
    {body: ['Synthetic draft body.'], diagnostic: 'body: received array; expected a string alias for body_text'},
    {body: 42, diagnostic: 'body: received number; expected a string alias for body_text'},
    {body: null, diagnostic: 'body: received null; expected a string alias for body_text'},
    {body: {text: 'Synthetic draft body.'}, diagnostic: 'body: received object; expected a string alias for body_text'},
  ])('rejects conflicting or unsupported body inputs before CoreEngine: %j', async ({diagnostic, ...bodyInput}) => {
    const observed = JSON.parse(await executeCanonicalAgentTool({...input, payload: {
      to_addrs: [{email: 'test@example.com'}], subject: 'Synthetic subject', ...bodyInput,
    }}, {} as any))
    expect(observed.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(observed.message).toContain(diagnostic)
    expect(state.execute).not.toHaveBeenCalled()
  })
  it.each([
    {to: 'other@example.com', to_addrs: payload.to_addrs},
    {to: ['test@example.com']},
    {to: 'Name <test@example.com>'},
    {to: 'test@example.com,other@example.com'},
    {to: 'not-an-email'},
    {to: 'test@example.com', send: true},
    {to: 'test@example.com', tenant_id: 'foreign'},
  ])('rejects conflicting, ambiguous or undeclared draft inputs before CoreEngine: %j', async recipient => {
    const observed = JSON.parse(await executeCanonicalAgentTool({...input, payload: {
      ...recipient, body_text: payload.body_text, account_selection_reason: 'model rationale',
    }}, {} as any))
    expect(observed.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(observed.planner_retryable).toBe(true)
    expect(observed.argument_repairs[0].kind).toBe('email_draft_output_field_ignored')
    if ('to_addrs' in recipient) expect(observed.message).toContain('conflicting recipient fields')
    if (Array.isArray(recipient.to)) expect(observed.message).toContain('unsupported alias form')
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('retains the ignored-field notice when the canonical draft owner refuses an account choice', async () => {
    state.execute.mockResolvedValue(result({state: 'refused', error: {
      code: 'MAIL_DRAFT_NO_CAPABLE_ACCOUNT', message: 'No capable account.', status: 409,
    }}))
    const observed = JSON.parse(await executeCanonicalAgentTool({...input, payload: {
      ...payload, account_selection_reason: 'model rationale',
    }}, {} as any))
    expect(observed.detected.draft_error_code).toBe('MAIL_DRAFT_NO_CAPABLE_ACCOUNT')
    expect(observed.argument_repairs[0].kind).toBe('email_draft_output_field_ignored')
    expect(observed).not.toHaveProperty('account_selection_reason')
  })
  it('keeps legacy success without a recorded selection reason explicitly unknown', async () => {
    state.execute.mockResolvedValue(
      result({
        state: 'replayed',
        draft_id: 'draft',
        provider_draft: {
          id: 'native',
          provider: 'microsoft',
          account_id: ACCOUNT,
          account_email: 'owner@example.com',
        },
      })
    )

    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)

    expect(observed.account_selection_reason).toBe('unknown')
    expect(observed.account_selection_guidance.unknown).toBe('do_not_claim_default')
    expect(observed.account_selection_guidance.offer_other_accounts).toBe(false)
  })
  it('replays one exact step identity but not a different user/tenant/turn', () => {
    const id = emailDraftRequestId(input)
    expect(id).toMatch(/^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-a[\da-f]{3}-[\da-f]{12}$/)
    expect(emailDraftRequestId({ ...input })).toBe(id)
    expect(emailDraftRequestId({ ...input, userId: 'another' })).not.toBe(id)
    expect(emailDraftRequestId({ ...input, tenantId: 'foreign' })).not.toBe(id)
    expect(
      emailDraftRequestId({ ...input, runtime: { ...input.runtime!, stepId: 'new' } })
    ).not.toBe(id)
  })
  it('requires actual user and durable identity before any write', async () => {
    for (const overrides of [{ userId: null }, { runtime: undefined }]) {
      const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx(overrides)))!)
      expect(observed.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    }
    expect(state.execute).not.toHaveBeenCalled()
  })
  it('returns only the actual permitted accounts as generic clickable choices', async () => {
    state.execute.mockResolvedValue(
      result({
        state: 'refused',
        error: {
          code: 'MAIL_DRAFT_ACCOUNT_REQUIRED',
          message: 'Choose your mail account.',
          status: 409,
          accounts: [
            { id: ACCOUNT, email: 'owner@example.com', provider: 'google' },
            {
              id: '55555555-5555-4555-8555-555555555555',
              email: 'alt@example.com',
              provider: 'microsoft',
            },
          ],
        },
      })
    )
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
    expect(observed.error_code).toBe('AMBIGUOUS_MATCH')
    expect(observed.runtime_retryable).toBe(false)
    expect(observed.recovery.tool_name).toBe('chat_message_create')
    expect(observed.recovery.example.response_choices).toEqual([
      {
        label: 'owner@example.com (google)',
        value: `owner@example.com (google, source_account_id=${ACCOUNT})`,
      },
      {
        label: 'alt@example.com (microsoft)',
        value:
          'alt@example.com (microsoft, source_account_id=55555555-5555-4555-8555-555555555555)',
      },
    ])
  })
  it('directs a zero-capable refusal to account settings without offering response choices', async () => {
    state.execute.mockResolvedValue(
      result({
        state: 'refused',
        error: {
          code: 'MAIL_DRAFT_NO_CAPABLE_ACCOUNT',
          message: 'Kein verbundenes Konto kann E-Mail-Entwürfe erstellen.',
          status: 409,
          reason: 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY',
          settings_path: '/settings/integrations#your-accounts',
        },
      })
    )

    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
    expect(observed.error_code).toBe('EXECUTION_ERROR')
    expect(observed.message).toBe('Kein verbundenes Konto kann E-Mail-Entwürfe erstellen.')
    expect(observed.detected).toMatchObject({
      draft_error_code: 'MAIL_DRAFT_NO_CAPABLE_ACCOUNT',
      reason: 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY',
      settings_path: '/settings/integrations#your-accounts',
    })
    expect(observed.recovery).toEqual({
      strategy: 'connect_a_mail_account',
      example: { settings_path: '/settings/integrations#your-accounts' },
    })
    expect(observed.planner_retryable).toBe(false)
    expect(JSON.stringify(observed)).not.toContain('response_choices')
  })
  it('forwards a known permission reason and its safe service message without inventing a diagnosis', async () => {
    state.execute.mockResolvedValue(
      result({
        state: 'refused',
        error: {
          code: 'MAIL_DRAFT_PERMISSION_REQUIRED',
          message: 'Für dieses Konto fehlt die E-Mail-Berechtigung',
          status: 409,
          reason: 'MAIL_DRAFT_PERMISSION_REQUIRED',
          settings_path: '/settings/integrations#your-accounts',
        },
      })
    )

    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
    expect(observed.message).toBe('Für dieses Konto fehlt die E-Mail-Berechtigung')
    expect(observed.detected).toMatchObject({
      draft_error_code: 'MAIL_DRAFT_PERMISSION_REQUIRED',
      reason: 'MAIL_DRAFT_PERMISSION_REQUIRED',
      settings_path: '/settings/integrations#your-accounts',
    })
    expect(observed.recovery.strategy).toBe('inform_the_user_without_recreating_the_draft')
    expect(observed.planner_retryable).toBe(false)
  })
  it('strips unrecognized runtime reasons and external settings links', async () => {
    state.execute.mockResolvedValue(
      result({
        state: 'refused',
        error: {
          code: 'MAIL_DRAFT_NOT_CREATED',
          message: 'Der Entwurf wurde nicht erstellt',
          status: 409,
          reason: 'https://untrusted.example/?token=must-not-cross',
          settings_path: 'https://untrusted.example/settings',
        },
      })
    )
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
    expect(observed.detected).toEqual({ draft_error_code: 'MAIL_DRAFT_NOT_CREATED' })
    expect(JSON.stringify(observed)).not.toContain('untrusted.example')
    expect(JSON.stringify(observed)).not.toContain('must-not-cross')
    expect(observed.planner_retryable).toBe(false)
  })
  it('foreign-mailbox refusal never asks to bypass or blindly retries', async () => {
    state.execute.mockResolvedValue(
      result({
        state: 'refused',
        error: {
          code: 'SENDER_NOT_PERMITTED',
          message: 'Mailbox unavailable',
          status: 403,
        },
      })
    )
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
    expect(observed.error_code).toBe('POLICY_DENIED')
    expect(observed.planner_retryable).toBe(false)
    expect(observed.detected).toEqual({ draft_error_code: 'SENDER_NOT_PERMITTED' })
  })
  it('unknown provider result cannot be represented as a created or sent message', async () => {
    state.execute.mockResolvedValue(
      result({
        state: 'refused',
        error: {
          code: 'MAIL_DRAFT_OUTCOME_UNKNOWN',
          message: 'Creation outcome is unknown.',
          status: 409,
          reason: 'PROVIDER_OUTCOME_UNKNOWN',
        },
      })
    )
    const observed = JSON.parse((await executeCanonicalAgentEmailDraftTool(ctx()))!)
    expect(observed.provider_draft).toBeUndefined()
    expect(observed.planner_retryable).toBe(false)
    expect(observed.detected.reason).toBe('PROVIDER_OUTCOME_UNKNOWN')
    expect(observed.recovery.strategy).toBe('inform_the_user_without_recreating_the_draft')
  })
  it('does not handle other tools', async () => {
    expect(
      await executeCanonicalAgentEmailDraftTool(ctx({ toolName: 'workspace_read' }))
    ).toBeNull()
    expect(state.execute).not.toHaveBeenCalled()
  })
})

it('has one contract for a draft and its revision, in words the chat can follow', () => {
  const { description = '' } = canonicalAgentToolRegistryEntries.find(entry => entry.name === 'email_draft_create')!.definition
  // The reader returns the rules of the owner only for exactly this read.
  expect(description).toContain('read_mode=list, answer_contract=list, direction=outbound, participants=[{email: the address, role: recipient}]')
  expect(description).toContain('Revision: write the whole mail again')
  expect(description).toContain('It stays unsent until the owner clicks send.')
  expect(description.split('dedicated writer')).toHaveLength(2)
  expect(description).not.toMatch(/UUID|asset_version_id|retry exact|via execute/)
})
