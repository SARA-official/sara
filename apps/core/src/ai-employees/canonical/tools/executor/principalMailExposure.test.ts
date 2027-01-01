import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The real dispatcher runs; only the mail readers are doubles, so the test observes what a reader
// is asked and what the session records.
const harness = vi.hoisted(() => ({
  mailResult: '',
  mailCalls: [] as Array<{ tool: string; userId: string | null | undefined }>,
  derivedResult: '',
  writes: [] as Array<{ tool: string; data: unknown }>,
  detailResult: '',
  outboundCalls: [] as string[],
  subprocessCalls: [] as string[],
  choreHandlerCalls: [] as string[],
  teamAuthorityCalls: [] as string[],
  taskCoreEngineCalls: [] as string[],
}))

vi.mock('./sourceDetailTools', () => ({
  executeCanonicalAgentSourceDetailTool: async (ctx: any) =>
    ['note_lookup_one', 'task_lookup_one'].includes(ctx.input.toolName)
      ? harness.detailResult
      : null,
}))

vi.mock('./crmTools', () => ({
  executeCanonicalAgentCrmTool: async (ctx: any) =>
    ctx.input.toolName.startsWith('crm_')
      ? JSON.stringify({ contacts: [{ id: 'c1', name: 'Ann', created_by: 'someone-else' }] })
      : null,
}))

vi.mock('./webTools', () => ({
  executeCanonicalAgentWebTool: async (ctx: any) => {
    if (!ctx.input.toolName.startsWith('web_')) return null
    harness.outboundCalls.push(ctx.input.toolName)
    return JSON.stringify({ results: [{ url: 'https://example.test' }] })
  },
}))

vi.mock('./taskTools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./taskTools')>()),
  executeCanonicalAgentTaskTool: async (ctx: any) => {
    if (ctx.input.toolName === 'task_create') {
      harness.taskCoreEngineCalls.push(ctx.input.toolName)
      return JSON.stringify({ task: { id: '40000000-0000-4000-8000-000000000001' } })
    }
    if (ctx.input.toolName !== 'task_comment_create') return null
    harness.writes.push({ tool: ctx.input.toolName, data: ctx.parsed.data })
    return 'OK: created system comment'
  },
}))

vi.mock('./choreTools', () => ({
  executeCanonicalAgentChoreTool: async (ctx: any) => {
    if (ctx.input.toolName !== 'employee_hidden_work_create') return null
    harness.choreHandlerCalls.push(ctx.input.toolName)
    return JSON.stringify({ chore_id: 'chore-1' })
  },
}))

vi.mock('./teamMessageTools', () => ({
  executeCanonicalAgentTeamMessageTool: async (ctx: any) => {
    if (ctx.input.toolName !== 'team_message_send') return null
    harness.teamAuthorityCalls.push(ctx.input.toolName)
    return JSON.stringify({ mailbox_message: { id: 'message-1' } })
  },
}))

vi.mock('./emailTools', () => ({
  executeCanonicalAgentEmailTool: async (ctx: any) => {
    if (!ctx.input.toolName.startsWith('email_')) return null
    harness.mailCalls.push({ tool: ctx.input.toolName, userId: ctx.input.userId })
    return harness.mailResult
  },
}))

vi.mock('./preparedObjectTools', () => ({
  executeCanonicalAgentPreparedObjectTool: async (ctx: any) =>
    // The prepared-object readers under their current names (renamed from prepared_*, 8180e08215).
    /^(known_item_|item_facts_read$|document_facts_read$|item_relationships_read$)/.test(ctx.input.toolName)
      ? harness.derivedResult
      : null,
}))

vi.mock('./toolBrokerTools', async (importOriginal) => ({
  // The dispatcher also asks this module for the pinned connection reads; the real one answers.
  ...(await importOriginal<typeof import('./toolBrokerTools')>()),
  executeCanonicalAgentToolBrokerTool: async (ctx: any) => {
    if (ctx.input.toolName === 'workspace_read') return harness.derivedResult
    if (ctx.input.toolName !== 'connected_system_read') return null
    harness.outboundCalls.push(ctx.input.toolName)
    return harness.derivedResult
  },
}))

vi.mock('./subprocessTools', () => ({
  executeCanonicalAgentSubprocessTool: async (ctx: any) => {
    if (ctx.input.toolName !== 'helper_run_start') return null
    harness.subprocessCalls.push(ctx.input.toolName)
    return JSON.stringify({ subprocess: { id: 'child-1' } })
  },
}))

import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from '.'
import { applyExecutionToolErrorContract } from './executionToolErrors'
import {
  hydrateSessionPrincipalMailRead,
  labelPrincipalMailDerivedPayload,
  principalMailRefusal,
  recordPrincipalMailRead,
  principalMailLegacyNotice,
  suspendPrincipalMailForForeignRedirect,
  toolResultCarriesMailContent,
  withPrincipalMailLabel,
  LABELLED_OUTPUT_FIELDS,
  withPrincipalMailOutputAudit,
} from './principalMailExposure'
import { identified, keysetCandidates, rawStatements, subqueryOf } from '../../../../tests/repository-double'
import { hydrateReferenceStore, serializeReferenceStore } from './references'
import { createCanonicalAgentToolReferenceStore } from '../../runtime/loopPromptCompaction'
import { enforceCanonicalAgentStepResultPersistenceBudget } from '../../runtime/toolResultBudget'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const AGENT_ID = '20000000-0000-4000-8000-000000000001'
const OWNER_AUTH_ID = '30000000-0000-4000-8000-000000000001'
const MEMBER_AUTH_ID = '31000000-0000-4000-8000-000000000001'
const TASK_ID = '40000000-0000-4000-8000-000000000001'
const MESSAGE_ID = '50000000-0000-4000-8000-000000000001'
const RESULT_ID = '60000000-0000-4000-8000-000000000001'
const SESSION_ID = '70000000-0000-4000-8000-000000000001'
const RUN_ID = '71000000-0000-4000-8000-000000000001'
const LABEL = "Contains content from Owner Name's mail."
const NOT_OWNER = 'Mail access only on runs started by the task owner.'
const DIFFERENT_USER =
  "Mail access unavailable: this session already contains another workspace user's mail."

const lookups: Array<{ table: string; where: unknown[] }> = []
/** Raw statements the fixture had no answer for (reset and checked per test). */
const unanswered: string[] = []
/** Rows the dispatcher's database answers with during a session (reset per test). */
let sessionRows: Record<string, unknown> = {}
function fakeDb(rows: Record<string, unknown> = {}): any {
  // The session history is read marked steps first, page by page.
  const history = () =>
    identified(
      [...(Array.isArray(rows.agent_session_step) ? (rows.agent_session_step as any[]) : [])].sort(
        (left, right) => Number(right.has_principal_mail_read) - Number(left.has_principal_mail_read)
      )
    )
  return {
    isTransaction: true,
    ...rawStatements(({ sql, parameters }) => {
      // A task write first reads the task's current version.
      if (sql.includes('SELECT to_jsonb(record) AS row FROM "task" record'))
        return [{ row: { id: TASK_ID, updated_at: '2026-09-25T12:00:00.000Z' } }]
      // Admission first asks whether this session descends from a background (proactive) one.
      if (sql.includes('AS needs_ancestry')) return [{ needs_ancestry: false }]
      // The dispatcher journals a refused or repaired call against its run before it answers.
      if (sql.includes('insert into public.tool_argument_repair_log'))
        return parameters.includes(RUN_ID) && parameters.includes(TENANT_ID)
          ? [{ id: parameters[0] }]
          : []
      if (sql.includes('update public.tool_argument_repair_log')) return []
      return null
    }, unanswered),
    selectFrom(table: any) {
      if (typeof table !== 'string') return keysetCandidates(history())
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'where')
              return (...args: unknown[]) => {
                lookups.push({ table, where: args })
                return query
              }
            if (key === 'executeTakeFirst')
              return async () => {
                if (table === 'agent_session_step as marker_step') {
                  const steps = Array.isArray(rows.agent_session_step) ? rows.agent_session_step as any[] : []
                  const markers = steps.filter(step => step.has_principal_mail_read === true)
                    .map(step => step.principal_mail_read)
                  const readers = [...new Set(markers.map(marker => typeof marker?.auth_user_id === 'string'
                    && marker.auth_user_id.trim() ? marker.auth_user_id.trim() : null).filter(Boolean))] as string[]
                  return { marker_count: markers.length, known_readers_count: readers.length,
                    known_reader: readers.sort()[0] ?? null,
                    has_unknown: markers.some(marker => typeof marker?.auth_user_id !== 'string' || !marker.auth_user_id.trim() || marker.unconfirmed_legacy_mail === true),
                    conflicting_readers: markers.some(marker => marker?.conflicting_readers === true),
                    legacy_reread_at: markers.map(marker => marker?.legacy_reread_at).filter(Boolean).sort().pop() ?? null }
                }
                return table === 'user_profiles'
                  ? { full_name: 'Owner Name', display_name: null, email: 'owner@example.test' }
                  : rows[table]
              }
            if (key === 'execute')
              return async () => {
                if (table === 'agent_session_step') return history()
                return Array.isArray(rows[table]) ? rows[table] : []
              }
            if (key === 'as') return () => subqueryOf(table)
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
  }
}

function session(
  userId: string | null,
  runtime: Record<string, unknown> = {},
  referenceStore?: CanonicalAgentExecutorInput['referenceStore']
) {
  const shared: Partial<CanonicalAgentExecutorInput> = { referenceStore }
  return {
    run: async (toolName: string, payload: unknown) => {
      const input: CanonicalAgentExecutorInput = {
        tenantId: TENANT_ID,
        agentId: AGENT_ID,
        userId,
        toolName: toolName as any,
        payload,
        referenceStore: shared.referenceStore,
        runtime: { sessionId: SESSION_ID, runId: RUN_ID, ...runtime } as any,
      }
      const result = await executeCanonicalAgentTool(input, fakeDb(sessionRows))
      shared.referenceStore = input.referenceStore
      return result
    },
    get store(): any {
      return shared.referenceStore
    },
  }
}

const mailContent = JSON.stringify({ id: MESSAGE_ID, subject: 'Offer', body_text: 'Private terms' })
const spawnPayload = {
  objective: 'Inspect the explicit source and return structured findings.',
  expected_output_schema_json: { type: 'object' },
  context_refs: [{ ref_type: 'object_ref', ref_id: 'object_ref:1' }],
  evidence_refs: [],
  allowed_tools: ['connected_system_read'],
  denied_tools: [],
  data_scopes: ['object:read'],
  write_scopes: [],
  budget_requested: { input_tokens: 10, output_tokens: 10, tool_calls: 1, cost_micros: 10 },
  deadline_at: '2099-08-15T12:00:00.000Z',
}
const chorePayload = { title: 'Follow up', description: 'Use the reviewed terms.' }
const teamMessagePayload = {
  recipient_employee_id: '80000000-0000-4000-8000-000000000001',
  reply_to_message_id: null,
  related_object_ref: null,
  kind: 'question',
  subject: 'Review terms',
  body: 'Please review these terms.',
  expects_reply: true,
  priority: 'normal',
  evidence_refs: [],
  artifact_refs: [],
}
const delegatedTaskPayload = { title: 'Review terms', assigned_agent_id: AGENT_ID }

function legacyMailStep(
  tool: string,
  result: string | undefined,
  payload: unknown = {}
): Record<string, unknown> {
  return {
    has_principal_mail_read: false,
    principal_mail_read: null,
    tool_key: tool,
    normalized_input_json: payload,
    result_status: 'success',
    has_tool_result: result !== undefined,
    tool_result: result ?? null,
  }
}

beforeEach(() => {
  harness.mailResult = mailContent
  harness.derivedResult = JSON.stringify({ objects: [{ id: 'o1', text: 'derived from mail' }] })
  harness.mailCalls = []
  harness.writes = []
  harness.detailResult = ''
  harness.outboundCalls = []
  harness.subprocessCalls = []
  harness.choreHandlerCalls = []
  harness.teamAuthorityCalls = []
  harness.taskCoreEngineCalls = []
  sessionRows = {}
  lookups.length = 0
  unanswered.length = 0
})

// A refusal must come from the barrier, never from a statement the fixture could not answer.
afterEach(() => expect(unanswered).toEqual([]))

describe('recording that the session read its principal mail', () => {
  it('marks the session when a mail reader returned content, naming the acting user', async () => {
    const run = session(OWNER_AUTH_ID)
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    expect(run.store.principalMailRead).toEqual({ authUserId: OWNER_AUTH_ID })
  })

  it.each([
    ['known_item_lookup_many', { selectors: [{ object_ref_id: RESULT_ID }] }],
    ['connected_system_read', { coverage_goal: 'bounded', provider: 'gmail', entity: 'contact', record_ref: 'x' }],
    ['connected_system_read', { coverage_goal: 'bounded', entity: 'contact', record_ref: 'x' }],
  ])('marks it for the mail-derived reader %s', async (tool, payload) => {
    const run = session(OWNER_AUTH_ID)
    await run.run(tool, payload)
    expect(run.store?.principalMailRead ?? null).toEqual({ authUserId: OWNER_AUTH_ID })
  })

  it.each([
    ['connected_system_operations_list', { provider: 'moco', user_intent: 'monthly revenue 2026' }],
    ['connected_system_read', { coverage_goal: 'bounded', providers: ['dolibarr'], entity: 'invoice', record_ref: 'x' }],
  ])('does not mark an explicit non-mail broker call %s', async (tool, payload) => {
    const run = session(OWNER_AUTH_ID)
    await run.run(tool, payload)
    expect(run.store?.principalMailRead ?? null).toBeNull()
  })

  it('marks workspace_read only in the email domain', () => {
    const read = (domain: string) => {
      const input: CanonicalAgentExecutorInput = {
        tenantId: TENANT_ID,
        agentId: AGENT_ID,
        userId: OWNER_AUTH_ID,
        toolName: 'workspace_read' as any,
        payload: { domain, answer_contract: 'list' },
      }
      recordPrincipalMailRead(input, harness.derivedResult)
      return input.referenceStore?.principalMailRead ?? null
    }
    expect(read('email')).toEqual({ authUserId: OWNER_AUTH_ID })
    expect(read('contact')).toBeNull()
  })

  it('marks a calendar read only when it returned mails beside its events, and never refuses the events', async () => {
    const read = (intent: string, ref: string) => {
      const input: CanonicalAgentExecutorInput = { tenantId: TENANT_ID, agentId: AGENT_ID, userId: OWNER_AUTH_ID, toolName: 'workspace_read' as any,
        payload: { domain: 'calendar', answer_contract: 'list', read_mode: 'next', filters: { intent } } }
      recordPrincipalMailRead(input, JSON.stringify({ result: { records: [{ preparation: { items: [{ record: { ref } }] } }] } }))
      return input
    }
    expect(read('preparation', 'email_message:' + MESSAGE_ID).referenceStore?.principalMailRead).toEqual({ authUserId: OWNER_AUTH_ID })
    expect(read('preparation', 'note:' + MESSAGE_ID).referenceStore?.principalMailRead ?? null).toBeNull()
    expect(read('overview', 'email_message:' + MESSAGE_ID).referenceStore?.principalMailRead ?? null).toBeNull()
    expect(await principalMailRefusal({ ...read('preparation', 'note:x'), referenceStore: { principalMailRefusal: 'withdrawn' } as never })).toBeNull()
  })

  it.each([
    ['a typed insufficient answer', { status: 'insufficient', insufficient_reason: 'x' }],
    ['a structured refusal', { error_code: 'POLICY_DENIED', message: 'no actor' }],
    ['a not-found', { error_code: 'NOT_FOUND', message: 'Email message not found' }],
    ['an empty search', { messages: [], next_cursor: null }],
    ['a zero count', { count: 0, results: [] }],
    ['not found', { found: false }],
  ])('does not count %s as a read', async (_label, result) => {
    harness.mailResult = JSON.stringify(result)
    const run = session(OWNER_AUTH_ID)
    await run.run('email_message_search', { query_text: 'offer' })
    expect(run.store?.principalMailRead ?? null).toBeNull()
  })

  it('counts an unrecognised non-empty success shape, erring toward the label', () => {
    expect(toolResultCarriesMailContent('plain text answer')).toBe(true)
    expect(toolResultCarriesMailContent(JSON.stringify([{ id: MESSAGE_ID }]))).toBe(true)
    expect(toolResultCarriesMailContent(JSON.stringify([]))).toBe(false)
    expect(toolResultCarriesMailContent('')).toBe(false)
  })
})

describe('mail access is refused without a principal', () => {
  it('refuses a mail reader on a run another member started, reading nothing (Y comments)', async () => {
    // The task loader resolved no principal for a run Y's comment started; the loop hands the
    // executor no acting user and the loader's reason.
    const run = session(null, { principalRefusal: NOT_OWNER })
    const result = JSON.parse(await run.run('email_message_search', { query_text: 'offer' }))

    expect(harness.mailCalls).toHaveLength(0)
    expect(result).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: { reason: 'principal_mail_access_refused' },
      recovery: { strategy: 'inform_the_human' },
    })
    expect(result.message).toContain(NOT_OWNER)
    expect(run.store?.principalMailRead ?? null).toBeNull()
  })

  it('lets the owner read on a run the owner started (X comments)', async () => {
    const run = session(OWNER_AUTH_ID)
    const result = await run.run('email_message_search', { query_text: 'offer' })

    expect(result).toBe(mailContent)
    expect(harness.mailCalls).toEqual([{ tool: 'email_message_search', userId: OWNER_AUTH_ID }])
  })

  it('refuses with a generic reason when the run has no principal and no stated reason', async () => {
    const result = JSON.parse(
      await session(null).run('email_message_read', { message_id: MESSAGE_ID })
    )
    expect(result.error_code).toBe('POLICY_DENIED')
    expect(result.message).toContain('has none')
    expect(harness.mailCalls).toHaveLength(0)
  })

  it.each(['opportunity_research', 'evidence_dossier_create', 'evidence_dossier_get'])(
    'refuses the email-backed %s without a principal',
    async (tool) => {
      const result = JSON.parse(await session(null).run(tool, {}))
      expect(result).toMatchObject({
        error_code: 'POLICY_DENIED',
        detected: { reason: 'principal_mail_access_refused', tool_name: tool },
      })
    }
  )

  it('does not refuse a non-mail tool without a principal', async () => {
    const result = await session(null).run('known_item_lookup_many', {
      selectors: [{ object_ref_id: RESULT_ID }],
    })
    expect(result).toBe(harness.derivedResult)
  })

  it("refuses from the loop's re-check, and keeps refusing for the rest of the run", async () => {
    const FOREIGN = 'Mail access only on tasks whose content comes only from the task owner.'
    const checks: string[] = []
    let answer: string | null = null
    const run = session(OWNER_AUTH_ID, {
      mailAccessCheck: async () => {
        checks.push('checked')
        return answer
      },
    })

    await run.run('email_message_read', { message_id: MESSAGE_ID })
    expect(harness.mailCalls).toHaveLength(1)

    // Another member's comment arrives mid-run: the next read re-checks and is refused.
    answer = FOREIGN
    const refused = JSON.parse(await run.run('email_message_read', { message_id: MESSAGE_ID }))
    expect(refused.message).toContain(FOREIGN)

    // Withdrawn for good: even a check that would pass now is not consulted.
    answer = null
    const still = JSON.parse(await run.run('email_message_read', { message_id: MESSAGE_ID }))
    expect(still.error_code).toBe('POLICY_DENIED')
    expect(checks).toHaveLength(2)
    expect(harness.mailCalls).toHaveLength(1)
  })

  it('fails closed when the re-check itself fails', async () => {
    const run = session(OWNER_AUTH_ID, {
      mailAccessCheck: async () => {
        throw new Error('down')
      },
    })
    const result = JSON.parse(await run.run('email_message_read', { message_id: MESSAGE_ID }))
    expect(result.error_code).toBe('POLICY_DENIED')
    expect(harness.mailCalls).toHaveLength(0)
  })

  it('withdraws mail access for the rest of the run after another member redirects it', async () => {
    const run = session(OWNER_AUTH_ID)
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    suspendPrincipalMailForForeignRedirect(run.store, OWNER_AUTH_ID, [{ userId: OWNER_AUTH_ID }])
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    expect(harness.mailCalls).toHaveLength(2)

    suspendPrincipalMailForForeignRedirect(run.store, OWNER_AUTH_ID, [{ userId: MEMBER_AUTH_ID }])
    const refused = JSON.parse(await run.run('email_message_read', { message_id: MESSAGE_ID }))
    expect(refused.error_code).toBe('POLICY_DENIED')
    expect(refused.message).toContain(NOT_OWNER)
    expect(harness.mailCalls).toHaveLength(2)
  })
})

describe('preserving output written after a principal mail read', () => {
  const readStore = () => {
    const store = createCanonicalAgentToolReferenceStore()
    store.principalMailRead = { authUserId: OWNER_AUTH_ID }
    return store
  }
  const label = (
    toolName: string,
    payload: Record<string, unknown>,
    store = readStore(),
    db = fakeDb()
  ) => labelPrincipalMailDerivedPayload({ db, tenantId: TENANT_ID, toolName, payload, store })

  it.each(Object.keys(LABELLED_OUTPUT_FIELDS))('keeps %s payload byte-for-byte unchanged', async (tool) => {
    const payload = {
      title: '  Original title  ', description: 'Original description\n', body: '  Original body\n',
      name: 'a'.repeat(500), notes: '', content: '  Original content  ',
      content_json: { principal_mail_notice: 'model content', value: 'exact' },
      metadata_json: { source: 'model', exact: true },
    }
    expect(LABELLED_OUTPUT_FIELDS[tool]).toEqual([])
    expect(await label(tool, payload)).toBe(payload)
    expect(await label(tool, payload, createCanonicalAgentToolReferenceStore())).toBe(payload)
    expect(await label(tool, {}, readStore())).toEqual({})
  })

  it.each(Object.keys(LABELLED_OUTPUT_FIELDS))('retains owner allow and foreign-member deny for %s', async (toolName) => {
    const input = {
      tenantId: TENANT_ID, agentId: AGENT_ID, userId: OWNER_AUTH_ID, toolName,
      payload: { title: 'Report', markdown: '# Explicit report' }, referenceStore: readStore(),
      runtime: { mailAccessCheck: async () => null },
    } as unknown as CanonicalAgentExecutorInput
    expect(await principalMailRefusal(input, fakeDb())).toBeNull()
    const denied = await principalMailRefusal({ ...input,
      runtime: { mailAccessCheck: async () => NOT_OWNER } as any,
    }, fakeDb())
    expect(JSON.parse(denied!)).toMatchObject({
      error_code: 'POLICY_DENIED',
      // Enrichment now reads own Sent evidence, so its reader refusal precedes the output gate.
      detected: { tool_name: toolName, reason: toolName === 'crm_contact_enrich_from_mail'
        ? 'principal_mail_access_refused' : 'principal_mail_output_blocked' },
    })
  })

  it('does not label acceptance list or its exact IDs and decisions', async () => {
    const payload = {
      company_id: 'company-exact',
      page: 2,
      page_size: 25,
      decision_id: 'decision-exact',
      subject_id: 'subject-exact',
      decision: 'accepted',
    }
    expect(await label('company_acceptance_list', payload)).toEqual(payload)
  })

  it('keeps calendar cancellation behind the foreign-member refusal gate without changing refs', async () => {
    const input = {
      tenantId: TENANT_ID,
      agentId: AGENT_ID,
      userId: OWNER_AUTH_ID,
      toolName: 'calendar_event_cancel',
      payload: { event_ref: 'event_1' },
      referenceStore: readStore(),
      runtime: {
        mailAccessCheck: async () =>
          'Mail access only on tasks whose content comes only from the task owner.',
      },
    } as unknown as CanonicalAgentExecutorInput

    const refused = await principalMailRefusal(input, fakeDb())
    const unchanged = await label('calendar_event_cancel', input.payload as Record<string, unknown>)

    expect(JSON.parse(refused as string)).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: { tool_name: 'calendar_event_cancel', reason: 'principal_mail_output_blocked' },
    })
    expect(unchanged).toEqual({ event_ref: 'event_1' })
  })

  it('allows the mail principal to create an Initiative but refuses after foreign content', async () => {
    const makeInput = (mailAccessCheck: () => Promise<string | null>) => {
      const referenceStore = readStore()
      return {
        tenantId: TENANT_ID,
        agentId: AGENT_ID,
        userId: OWNER_AUTH_ID,
        toolName: 'initiative_create',
        payload: { name: 'ASMÖ onboarding', definition: 'Offer terms.' },
        referenceStore,
        runtime: { mailAccessCheck },
      } as unknown as CanonicalAgentExecutorInput
    }

    const allowed = await principalMailRefusal(
      makeInput(async () => null),
      fakeDb()
    )
    const denied = await principalMailRefusal(
      makeInput(
        async () => 'Mail access only on tasks whose content comes only from the task owner.'
      ),
      fakeDb()
    )

    expect(allowed).toBeNull()
    expect(JSON.parse(denied as string)).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: {
        tool_name: 'initiative_create',
        reason: 'principal_mail_output_blocked',
      },
    })
    expect(denied).toContain('other members contributed content')
  })

  it('allows the mail principal to create a Board but refuses after foreign content', async () => {
    const makeInput = (mailAccessCheck: () => Promise<string | null>) => {
      const referenceStore = readStore()
      return {
        tenantId: TENANT_ID,
        agentId: AGENT_ID,
        userId: OWNER_AUTH_ID,
        toolName: 'board_create',
        payload: { name: 'Partner follow-up', description: 'Track partner work.' },
        referenceStore,
        runtime: { mailAccessCheck },
      } as unknown as CanonicalAgentExecutorInput
    }

    const allowed = await principalMailRefusal(
      makeInput(async () => null),
      fakeDb()
    )
    const denied = await principalMailRefusal(
      makeInput(async () => NOT_OWNER),
      fakeDb()
    )

    expect(allowed).toBeNull()
    expect(JSON.parse(denied as string)).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: {
        tool_name: 'board_create',
        reason: 'principal_mail_output_blocked',
      },
    })
    expect(denied).toContain('other members contributed content')
  })

  it('preserves exact contact notes, addresses, phones and omitted notes', async () => {
    const payload = { first_name: 'Ada', notes: '  Private context  ', email: 'Ada+tag@example.test', phone: '+43 1 234' }
    expect(await label('crm_contact_create', payload)).toBe(payload)
    expect(await label('crm_contact_update', payload)).toBe(payload)
    expect(await label('crm_contact_create', { first_name: 'Ada' })).toEqual({ first_name: 'Ada' })
  })

  it('keeps Company record fields exact: name, industry and size are never labelled', async () => {
    const create = {
      name: ' Northwind ',
      website: ' https://northwind.example ',
      domain: ' northwind.example ',
      industry: ' Logistics ',
      size: ' 1-50 employees ',
      contact_id: TASK_ID,
    }
    expect(await label('company_create', create)).toEqual(create)

    const update = {
      company_id: TASK_ID,
      contact_id: MESSAGE_ID,
      website: ' https://new.northwind.example ',
      industry: ' Software ',
    }
    const restore = { company_id: TASK_ID }
    expect(await label('company_update', update)).toEqual(update)
    expect(await label('company_restore', restore)).toEqual(restore)

    const makeInput = (mailAccessCheck: () => Promise<string | null>) =>
      ({
        tenantId: TENANT_ID,
        agentId: AGENT_ID,
        userId: OWNER_AUTH_ID,
        toolName: 'company_update',
        payload: update,
        referenceStore: readStore(),
        runtime: { mailAccessCheck },
      }) as unknown as CanonicalAgentExecutorInput
    const allowed = await principalMailRefusal(
      makeInput(async () => null),
      fakeDb()
    )
    const denied = await principalMailRefusal(
      makeInput(async () => NOT_OWNER),
      fakeDb()
    )
    const restoreDenied = await principalMailRefusal(
      {
        ...makeInput(async () => NOT_OWNER),
        toolName: 'company_restore',
        payload: restore,
      },
      fakeDb()
    )
    expect(allowed).toBeNull()
    expect(JSON.parse(denied as string)).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: { tool_name: 'company_update', reason: 'principal_mail_output_blocked' },
    })
    expect(JSON.parse(restoreDenied as string)).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: { tool_name: 'company_restore', reason: 'principal_mail_output_blocked' },
    })
  })

  it.each(['crm_contact_create', 'crm_contact_update', 'email_draft_create'])(
    'allows the mail principal to use %s but refuses it after foreign content',
    async (toolName) => {
      const makeInput = (mailAccessCheck: () => Promise<string | null>) =>
        ({
          tenantId: TENANT_ID,
          agentId: AGENT_ID,
          userId: OWNER_AUTH_ID,
          toolName,
          payload:
            toolName === 'crm_contact_create'
              ? { first_name: 'Ada', last_name: 'Lovelace', email: 'ada@example.test' }
              : { contact_id: TASK_ID, record_version: 9, email: 'ada@example.test' },
          referenceStore: readStore(),
          runtime: { mailAccessCheck },
        }) as unknown as CanonicalAgentExecutorInput

      const allowed = await principalMailRefusal(
        makeInput(async () => null),
        fakeDb()
      )
      const denied = await principalMailRefusal(
        makeInput(async () => NOT_OWNER),
        fakeDb()
      )

      expect(allowed).toBeNull()
      expect(JSON.parse(denied as string)).toMatchObject({
        error_code: 'POLICY_DENIED',
        detected: {
          tool_name: toolName,
          reason: 'principal_mail_output_blocked',
        },
      })
      expect(denied).toContain('other members contributed content')
    }
  )

  it.each([
    ['task_update', { task_id: TASK_ID }],
    ['task_delete', { task_id: TASK_ID }],
    [
      'document_place',
      {
        action: 'place',
        asset_id: '80000000-0000-4000-8000-000000000001',
        folder_id: '81000000-0000-4000-8000-000000000001',
      },
    ],
  ] as const)(
    'keeps owner mail available for scalar writes like %s and refuses proven foreign-member content',
    async (toolName, payload) => {
      const makeInput = (mailAccessCheck: () => Promise<string | null>) =>
        ({
          tenantId: TENANT_ID,
          agentId: AGENT_ID,
          userId: OWNER_AUTH_ID,
          toolName,
          payload,
          referenceStore: readStore(),
          runtime: { mailAccessCheck },
        }) as unknown as CanonicalAgentExecutorInput
      expect(
        await principalMailRefusal(
          makeInput(async () => null),
          fakeDb()
        )
      ).toBeNull()
      const denied = await principalMailRefusal(
        makeInput(async () => NOT_OWNER),
        fakeDb()
      )
      expect(JSON.parse(denied as string)).toMatchObject({
        error_code: 'POLICY_DENIED',
        detected: { tool_name: toolName, reason: 'principal_mail_output_blocked' },
      })
    }
  )

  it('does not read stored artifact metadata or resolve a label to rewrite output', async () => {
    const payload = { task_id: TASK_ID, result_id: RESULT_ID, status: 'final' }
    expect(await label('task_result_update', payload)).toBe(payload)
    expect(lookups).toEqual([])
  })

  it('keeps remembered questions exact even when a legacy in-process label exists', () => {
    const store = readStore()
    store.principalMailRead!.label = LABEL
    expect(withPrincipalMailLabel('  Accept?\n', store)).toBe('  Accept?\n')
  })

  it('resolves audit attribution only in the admitted tenant and principal', async () => {
    const input = { tenantId: TENANT_ID, agentId: AGENT_ID, userId: OWNER_AUTH_ID,
      toolName: 'task_create', payload: {}, referenceStore: readStore() } as CanonicalAgentExecutorInput
    expect(await withPrincipalMailOutputAudit(input, fakeDb(), async () => 'unchanged')).toBe('unchanged')
    expect(lookups).toContainEqual({ table: 'user_profiles', where: ['user_id', '=', OWNER_AUTH_ID] })
    expect(lookups).toContainEqual({ table: 'user_profiles', where: ['tenant_id', '=', TENANT_ID] })
    await expect(withPrincipalMailOutputAudit({ ...input, userId: MEMBER_AUTH_ID }, fakeDb(), async () => 'must not run'))
      .rejects.toThrow('MAIL_AUDIT_PRINCIPAL_MISMATCH')
  })

})

describe('the record is session-scoped', () => {
  it('survives the runtime-reference snapshot a step persists', () => {
    const store = createCanonicalAgentToolReferenceStore()
    store.principalMailRead = { authUserId: OWNER_AUTH_ID, label: LABEL }
    const snapshot = serializeReferenceStore(store)
    expect(snapshot.principal_mail_read).toEqual({ auth_user_id: OWNER_AUTH_ID })

    const next = createCanonicalAgentToolReferenceStore()
    hydrateReferenceStore(next, [JSON.parse(JSON.stringify(snapshot))])
    expect(next.principalMailRead).toEqual({ authUserId: OWNER_AUTH_ID })
  })

  it('survives a step result that exceeds its budget and loses its snapshot', () => {
    const store = createCanonicalAgentToolReferenceStore()
    store.principalMailRead = { authUserId: OWNER_AUTH_ID }
    const persisted = enforceCanonicalAgentStepResultPersistenceBudget({
      toolName: 'email_message_search',
      resultJson: {
        tool_result: 'x'.repeat(50_000),
        runtime_references: {
          ...serializeReferenceStore(store),
          web_sources: Array.from({ length: 200 }, (_, index) => ({
            title: 'y'.repeat(200),
            url: `https://example.test/${index}`,
          })),
        },
      },
      maxBytes: 4_096,
    })
    expect(persisted.runtime_references).toMatchObject({
      snapshot_kind: 'omitted',
      principal_mail_read: { auth_user_id: OWNER_AUTH_ID },
    })
  })

  it('is absent from the snapshot of a session that read no mail', () => {
    expect(serializeReferenceStore(createCanonicalAgentToolReferenceStore())).not.toHaveProperty(
      'principal_mail_read'
    )
  })

  it("is re-read from the session's step rows when a later run starts", async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: fakeDb({
        agent_session_step: [
          {
            has_principal_mail_read: true,
            principal_mail_read: { auth_user_id: OWNER_AUTH_ID },
          },
        ],
      }),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead).toEqual({ authUserId: OWNER_AUTH_ID })
    expect(lookups).toContainEqual({
      table: 'agent_session_step',
      where: ['session_id', '=', SESSION_ID],
    })
  })

  it('keeps a malformed explicit runtime marker unconfirmed without inventing a foreign reader', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: fakeDb({
        agent_session_step: [
          {
            has_principal_mail_read: true,
            principal_mail_read: 'corrupt',
          },
        ],
      }),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead).toEqual({ authUserId: null, legacyUnconfirmed: true })
  })

  it('counts a legacy mail-reader step with content, unnamed', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: fakeDb({
        agent_session_step: [legacyMailStep('email_message_read', mailContent)],
      }),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead).toEqual({ authUserId: null, legacyUnconfirmed: true })
  })

  it('does not count a legacy asset search whose product result is empty', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: fakeDb({
        agent_session_step: [legacyMailStep('asset_document_search', '{"results":[]}')],
      }),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead ?? null).toBeNull()
  })

  it('keeps exposure when an earlier legacy read had content and a later asset search is empty', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: fakeDb({
        agent_session_step: [
          legacyMailStep('asset_document_search', '{"results":[{"id":"doc-1"}]}'),
          legacyMailStep('asset_document_search', '{"results":[]}'),
        ],
      }),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead).toEqual({ authUserId: null, legacyUnconfirmed: true })
  })

  it('keeps an explicit non-mail broker result outside principal-mail exposure', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: fakeDb({
        agent_session_step: [
          legacyMailStep('connected_system_read', '{"records":[{"id":"invoice-1"}]}', {
            provider: 'moco',
            entity: 'invoice',
          }),
        ],
      }),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead ?? null).toBeNull()
  })

  it.each([
    ['missing', legacyMailStep('asset_document_search', undefined)],
    ['corrupt', legacyMailStep('asset_document_search', '{not-json')],
  ])('keeps unknown provenance when a legacy reader has a %s stored result', async (_kind, step) => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: fakeDb({ agent_session_step: [step] }),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead).toEqual({ authUserId: null, legacyUnconfirmed: true })
  })

  it('keeps an overflowing legacy body scan explicitly unconfirmed', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    const legacySteps = Array.from({ length: 257 }, () =>
      legacyMailStep('asset_document_search', '{"results":[]}')
    )
    await hydrateSessionPrincipalMailRead({
      db: fakeDb({ agent_session_step: legacySteps }),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead).toEqual({ authUserId: null, legacyUnconfirmed: true })
  })

  it('leaves a session without mail steps unmarked', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: fakeDb(),
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead ?? null).toBeNull()
  })

  it('keeps unavailable session evidence unconfirmed', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({
      db: {
        isTransaction: true,
        selectFrom: () => {
          throw new Error('down')
        },
      } as any,
      tenantId: TENANT_ID,
      sessionId: SESSION_ID,
      store,
    })
    expect(store.principalMailRead).toEqual({ authUserId: null, legacyUnconfirmed: true })
  })
})

describe('using mail the session already holds', () => {
  const FOREIGN = 'Mail access only on tasks whose content comes only from the task owner.'
  const comment = { task_id: TASK_ID, body: 'Summary' }

  it('lets a clean run write (the loop labels it)', async () => {
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null })
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    expect(await run.run('task_comment_create', comment)).toBe('OK: created system comment')
    expect(harness.writes).toHaveLength(1)
  })

  it("refuses output writers once another member's content arrives after the mail was read", async () => {
    let answer: string | null = null
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => answer })
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    answer = FOREIGN

    const refused = JSON.parse(await run.run('task_comment_create', comment))
    expect(refused).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: { reason: 'principal_mail_output_blocked', tool_name: 'task_comment_create' },
      recovery: { strategy: 'inform_the_human' },
    })
    expect(refused.message).toContain(
      "This task's context contains mail from Owner Name; output is blocked because other members contributed content."
    )
    expect(harness.writes).toHaveLength(0)
  })

  it('refuses output writers on a later run of the session that has no principal', async () => {
    // The session read the owner's mail in an earlier run; this run (another member's comment
    // started it) has no principal. The hydrated record is all it knows.
    const hydrated = createCanonicalAgentToolReferenceStore()
    hydrated.principalMailRead = { authUserId: OWNER_AUTH_ID }
    const later = session(
      null,
      { principalRefusal: 'Mail access only on runs started by the task owner.' },
      hydrated
    )

    const refused = JSON.parse(await later.run('task_comment_create', comment))
    expect(refused.detected.reason).toBe('principal_mail_output_blocked')
    expect(refused.message).toContain("this run does not act for the mail's owner")
    expect(harness.writes).toHaveLength(0)
  })

  it('does not block writers in a session that never read principal mail', async () => {
    const run = session(null, {
      principalRefusal: 'Mail access only on runs started by the task owner.',
    })
    expect(await run.run('task_comment_create', comment)).toBe('OK: created system comment')
  })

  it.each([
    ['another user', OWNER_AUTH_ID, MEMBER_AUTH_ID],
  ])(
    'refuses mail readers and output writers when the session holds mail from %s',
    async (_label, exposedUserId, runUserId) => {
      const hydrated = createCanonicalAgentToolReferenceStore()
      hydrated.principalMailRead = { authUserId: exposedUserId }
      const later = session(runUserId, { mailAccessCheck: async () => null }, hydrated)

      const readRefusal = JSON.parse(
        await later.run('email_message_read', { message_id: MESSAGE_ID })
      )
      const outputRefusal = JSON.parse(await later.run('task_comment_create', comment))

      expect(readRefusal).toMatchObject({
        error_code: 'POLICY_DENIED',
        detected: { reason: 'principal_mail_access_refused' },
      })
      expect(outputRefusal).toMatchObject({
        error_code: 'POLICY_DENIED',
        detected: { reason: 'principal_mail_output_blocked' },
      })
      expect(readRefusal.message).toContain(DIFFERENT_USER)
      expect(outputRefusal.message).toContain(DIFFERENT_USER)
      expect(harness.mailCalls).toHaveLength(0)
      expect(harness.writes).toHaveLength(0)
    }
  )

  it('re-reads an unnamed legacy exposure through the current owner and reports the uncertainty', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    store.principalMailRead = { authUserId: null }
    const later = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null }, store)
    expect(principalMailLegacyNotice(store)).toContain('no current re-read yet')
    expect(await later.run('email_message_read', { message_id: MESSAGE_ID })).toBe(mailContent)
    expect(store.principalMailRead).toMatchObject({ authUserId: OWNER_AUTH_ID, legacyUnconfirmed: true })
    expect(Number.isNaN(Date.parse(store.principalMailRead!.legacyReReadAt!))).toBe(false)
    expect(principalMailLegacyNotice(store)).toContain(`re-read at ${store.principalMailRead!.legacyReReadAt}`)
    expect(await later.run('task_comment_create', comment)).toBe('OK: created system comment')
    expect(harness.mailCalls).toEqual([{ tool: 'email_message_read', userId: OWNER_AUTH_ID }])
    expect(harness.writes).toHaveLength(1)
  })

  it.each(['insufficient', 'missing'])('does not turn an %s current lookup into ownership or DIFFERENT_USER', async kind => {
    const store = createCanonicalAgentToolReferenceStore()
    store.principalMailRead = { authUserId: null }
    // A reader's refusal leaves the dispatcher in the canonical error contract (0b516182d3), so the
    // double answers in the form that contract leaves unchanged.
    const inContract = (result: string) => applyExecutionToolErrorContract('email_message_read', result)
    harness.mailResult = kind === 'insufficient' ? '{"status":"insufficient"}'
      : inContract(inContract('{"error_code":"NOT_FOUND","message":"not currently readable"}'))
    const later = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null }, store)
    expect(await later.run('email_message_read', { message_id: MESSAGE_ID })).toBe(harness.mailResult)
    expect(store.principalMailRead?.authUserId).toBeNull()
    expect(Number.isNaN(Date.parse(store.principalMailRead!.legacyReReadAt!))).toBe(false)
    expect(principalMailLegacyNotice(store)).toContain('did not confirm a reader')
    expect(principalMailLegacyNotice(store)).toContain('could not confirm who owns these mails')
    expect(principalMailLegacyNotice(store)).not.toContain(DIFFERENT_USER)
    // An honest completion/notice stays writable with its ordinary audit, without false owner-mail attribution.
    expect(await later.run('task_comment_create', comment)).toBe('OK: created system comment')
  })

  it('does not confirm an unnamed historical mailbox reader from a generic derived-object read', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    store.principalMailRead = { authUserId: null }
    const later = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null }, store)
    expect(await later.run('known_item_lookup_many', { selectors: [{ object_ref_id: RESULT_ID }] }))
      .toBe(harness.derivedResult)
    expect(store.principalMailRead?.authUserId).toBeNull()
    expect(principalMailLegacyNotice(store)).toContain('no current re-read yet')
  })

  it('retains the current task foreign-content fence even for an unnamed legacy marker', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    store.principalMailRead = { authUserId: null }
    const later = session(OWNER_AUTH_ID, { mailAccessCheck: async () => FOREIGN }, store)
    const refused = JSON.parse(await later.run('email_message_read', { message_id: MESSAGE_ID }))
    expect(refused.error_code).toBe('POLICY_DENIED')
    expect(refused.message).toContain(FOREIGN)
    expect(harness.mailCalls).toHaveLength(0)
  })

  it('does not turn an empty historical marker into a conflicting known owner', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    await hydrateSessionPrincipalMailRead({ db: fakeDb({ agent_session_step: [
      { has_principal_mail_read: true, principal_mail_read: { auth_user_id: '   ' } },
      { has_principal_mail_read: true, principal_mail_read: { auth_user_id: OWNER_AUTH_ID } },
    ] }), tenantId: TENANT_ID, sessionId: SESSION_ID, store })
    expect(store.principalMailRead).toEqual({ authUserId: OWNER_AUTH_ID, legacyUnconfirmed: true })
  })

  it('finds conflicting known readers beyond the bounded legacy body window', async () => {
    const store = createCanonicalAgentToolReferenceStore()
    const marker = (id: string | null) => ({ has_principal_mail_read: true, principal_mail_read: { auth_user_id: id } })
    await hydrateSessionPrincipalMailRead({ db: fakeDb({ agent_session_step: [
      ...Array.from({ length: 300 }, () => marker(null)), marker(OWNER_AUTH_ID), marker(MEMBER_AUTH_ID),
    ] }), tenantId: TENANT_ID, sessionId: SESSION_ID, store })
    expect(store.principalMailRead).toMatchObject({ authUserId: null, conflictingReaders: true })
    const later = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null }, store)
    const refused = JSON.parse(await later.run('email_message_read', { message_id: MESSAGE_ID }))
    expect(refused.error_code).toBe('POLICY_DENIED')
    expect(refused.message).toContain(DIFFERENT_USER)
    expect(harness.mailCalls).toHaveLength(0)
  })

  it('lets the same user continue reading and writing with a hydrated session exposure', async () => {
    const hydrated = createCanonicalAgentToolReferenceStore()
    hydrated.principalMailRead = { authUserId: OWNER_AUTH_ID }
    const later = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null }, hydrated)

    expect(await later.run('email_message_read', { message_id: MESSAGE_ID })).toBe(mailContent)
    expect(await later.run('task_comment_create', comment)).toBe('OK: created system comment')
    expect(harness.mailCalls).toHaveLength(1)
    expect(harness.writes).toHaveLength(1)
  })

  it('gates mail-derived readers by the content rule on a run with a principal', async () => {
    const withdrawn = session(OWNER_AUTH_ID, { mailAccessCheck: async () => FOREIGN })
    const refused = JSON.parse(
      await withdrawn.run('known_item_lookup_many', {
        selectors: [{ object_ref_id: RESULT_ID }],
      })
    )
    expect(refused.error_code).toBe('POLICY_DENIED')
    expect(refused.message).toContain(FOREIGN)

    const clean = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null })
    expect(
      await clean.run('known_item_lookup_many', { selectors: [{ object_ref_id: RESULT_ID }] })
    ).toBe(harness.derivedResult)
  })

  it('refuses a first broker read when the task content rule withdrew mail access', async () => {
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => FOREIGN })
    const refused = JSON.parse(
      await run.run('connected_system_read', {
        provider: 'gmail',
        entity: 'contact',
        record_ref: 'x',
      })
    )

    expect(refused).toMatchObject({
      error_code: 'POLICY_DENIED',
      detected: { reason: 'principal_mail_access_refused', tool_name: 'connected_system_read' },
    })
    expect(refused.message).toContain(FOREIGN)
    expect(harness.outboundCalls).toHaveLength(0)
  })
})

describe('outbound tools once the session holds principal mail (decided 2026-10-01)', () => {
  it.each([
    'web_search',
    'web_page_read',
    'connected_system_read',
    'connected_record_find',
    'source_summary_create',
    'connected_system_operations_list',
    'connected_result_read',
    'uconnector_connection_action',
    'connected_change_propose',
  ])('no longer refuses %s after the session read mail', async (tool) => {
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null })
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    const result = await run.run(tool, { query: 'offer terms', limit: 5 })
    expect(result).not.toContain('outbound_disabled_after_mail_read')
    expect(result).not.toContain('POLICY_DENIED')
  })

  it('dispatches web search and a connector-backed broker read after the session read mail', async () => {
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null })
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    await run.run('web_search', { query: 'offer terms', limit: 5 })
    await run.run('connected_system_read', { coverage_goal: 'bounded', provider: 'crm', entity: 'contact', record_ref: 'x' })
    expect(harness.outboundCalls).toEqual(['web_search', 'connected_system_read'])
  })

  it('still creates subprocesses and delegates after the session read mail', async () => {
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null })
    await run.run('email_message_read', { message_id: MESSAGE_ID })

    const subprocess = JSON.parse(await run.run('helper_run_start', spawnPayload))
    expect(subprocess).toMatchObject({ subprocess: { id: 'child-1' } })
    expect(harness.subprocessCalls).toEqual(['helper_run_start'])

    await run.run('employee_hidden_work_create', chorePayload)
    await run.run('team_message_send', teamMessagePayload)
    await run.run('task_create', delegatedTaskPayload)
    expect(harness.choreHandlerCalls).toEqual(['employee_hidden_work_create'])
    expect(harness.teamAuthorityCalls).toEqual(['team_message_send'])
    expect(harness.taskCoreEngineCalls).toEqual(['task_create'])
  })
})

describe('reading content other members wrote taints the run (ruling A(iii))', () => {
  const PAUSED = 'Mail access paused: this run read content from other members.'
  const note = (owner: string) =>
    JSON.stringify({ note: { id: 'n1', owner_id: owner, versions: [{ created_by: owner }] } })

  it("pauses mail after reading another member's note, with the visible reason", async () => {
    harness.detailResult = note(MEMBER_AUTH_ID)
    sessionRows['user_profiles'] = [{ id: 'member-profile', user_id: MEMBER_AUTH_ID }]
    const run = session(OWNER_AUTH_ID)
    await run.run('note_lookup_one', { note_id: RESULT_ID })
    const refused = JSON.parse(await run.run('email_message_read', { message_id: MESSAGE_ID }))
    expect(refused.error_code).toBe('POLICY_DENIED')
    expect(refused.message).toContain(PAUSED)
    expect(harness.mailCalls).toHaveLength(0)
  })

  it("does not taint on the principal's own note", async () => {
    harness.detailResult = note(OWNER_AUTH_ID)
    const run = session(OWNER_AUTH_ID)
    await run.run('note_lookup_one', { note_id: RESULT_ID })
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    expect(harness.mailCalls).toHaveLength(1)
  })

  it('does not taint when a note result carries no proven foreign authorship', async () => {
    harness.detailResult = JSON.stringify({ note: { id: 'n1', title: 'Untitled' } })
    const run = session(OWNER_AUTH_ID)
    await run.run('note_lookup_one', { note_id: RESULT_ID })
    expect(run.store?.principalMailRefusal ?? null).toBeNull()
  })

  it('does not taint after a context pack read without authorship', async () => {
    harness.derivedResult = JSON.stringify({ objects: [{ id: 'o1', text: 'x' }] })
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null })
    await run.run('known_item_lookup_many', { selectors: [{ object_ref_id: RESULT_ID }] })
    expect(run.store?.principalMailRefusal ?? null).toBeNull()
  })

  it('still taints a context pack with a proven foreign member author', async () => {
    harness.derivedResult = JSON.stringify({
      objects: [{ id: 'o1', text: 'x', author_user_id: MEMBER_AUTH_ID }],
    })
    sessionRows['user_profiles'] = [{ id: 'member-profile', user_id: MEMBER_AUTH_ID }]
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null })
    await run.run('known_item_lookup_many', { selectors: [{ object_ref_id: RESULT_ID }] })
    expect(run.store?.principalMailRefusal).toBe(PAUSED)
  })

  it("taints after reading a task another member wrote into (the task's content rule)", async () => {
    harness.detailResult = JSON.stringify({ task: { id: TASK_ID, title: 'Theirs' } })
    sessionRows['task_comment as comment'] = [
      { author_user_id: MEMBER_AUTH_ID, created_at: new Date() },
    ]
    const run = session(OWNER_AUTH_ID)
    await run.run('task_lookup_one', { task_id: TASK_ID })
    expect(run.store.principalMailRefusal).toBe(PAUSED)
  })

  it('does not taint after reading a task only the principal wrote into', async () => {
    harness.detailResult = JSON.stringify({ task: { id: TASK_ID, title: 'Mine' } })
    sessionRows['task_comment as comment'] = [
      { author_user_id: OWNER_AUTH_ID, created_at: new Date() },
    ]
    const run = session(OWNER_AUTH_ID)
    await run.run('task_lookup_one', { task_id: TASK_ID })
    expect(run.store?.principalMailRefusal ?? null).toBeNull()
  })

  it.each([
    ['CRM data', 'crm_contact_search_text', { text: 'Ann', limit: 5 }],
    ['external mail', 'email_message_read', { message_id: MESSAGE_ID }],
  ])('does not taint on %s', async (_label, tool, payload) => {
    const run = session(OWNER_AUTH_ID)
    await run.run(tool, payload)
    expect(run.store?.principalMailRefusal ?? null).toBeNull()
  })

  it('refuses output writers after a taint when the session already holds mail', async () => {
    const run = session(OWNER_AUTH_ID, { mailAccessCheck: async () => null })
    await run.run('email_message_read', { message_id: MESSAGE_ID })
    harness.detailResult = note(MEMBER_AUTH_ID)
    sessionRows['user_profiles'] = [{ id: 'member-profile', user_id: MEMBER_AUTH_ID }]
    await run.run('note_lookup_one', { note_id: RESULT_ID })
    const refused = JSON.parse(
      await run.run('task_comment_create', { task_id: TASK_ID, body: 'Summary' })
    )
    expect(refused.detected.reason).toBe('principal_mail_output_blocked')
    expect(refused.message).toContain(PAUSED)
    expect(harness.writes).toHaveLength(0)
  })
})
