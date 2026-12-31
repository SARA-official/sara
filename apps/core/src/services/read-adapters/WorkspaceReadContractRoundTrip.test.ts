import { describe, expect, it, vi } from 'vitest'

import {
  workspaceReadInternalSingleSchema,
  workspaceReadSingleSchema,
  compileProviderSafeJsonSchema,
} from '../../ai-employees/canonical/tools/schemas'
import { WORKSPACE_READ_DOMAINS } from './domains'
import {
  toWorkspaceReadAdapterInput,
  WORKSPACE_READ_CONSUMED_FIELDS,
  WORKSPACE_READ_WRAPPER_CONSUMED_FIELDS,
  type WorkspaceReadRequest,
} from './workspaceReadRequest'

// Contract projection tests do not need the application runtime's validated environment.
vi.mock('../../config/env', () => ({ env: {} }))

/**
 * The two guards doc 07 §5 asks for, against the defect this project keeps hitting: a field that
 * both ends handle correctly and something in the middle drops.
 *
 * It has arrived three separate ways already — a Fastify response schema that omitted a property so
 * the serializer stripped it; a broker that forwarded four of the seven intent fields the model had
 * supplied correctly; an untyped filter bag that accepted any key and consumed eight. Every one was
 * silent, and every one passed its own unit tests on both sides.
 */

const schema = workspaceReadSingleSchema

/**
 * The union member that owns one domain, found by its discriminant rather than by probing.
 *
 * Probing with a hand-written minimal call only works while every member accepts that call, and it
 * stopped being true the moment members made `read_mode` required with their own values. A domain
 * whose member has any other required field would then find no member at all, and the round-trip
 * guard would go quiet for exactly the domain it was added for. Reading the discriminant is what
 * the discriminated union itself does.
 */
function memberShapeKeys(domain: string): string[] {
  const contract = domain === 'current_state' ? workspaceReadInternalSingleSchema : schema
  const members = (contract as unknown as { options: Array<{ shape: Record<string, unknown> }> })
    .options
  const member = members.find((option) => {
    const discriminant = option.shape.domain as
      | { safeParse(value: unknown): { success: boolean } }
      | undefined
    return discriminant?.safeParse(domain).success === true
  })
  expect(member, `no union member accepts domain=${domain}`).toBeDefined()
  // status_message is consumed by the runtime, not a source selector.
  return Object.keys(member!.shape).filter(key => key !== 'status_message').sort()
}

const MAXIMAL: Record<string, Record<string, unknown>> = {
  current_state: {
    domain: 'current_state', answer_contract: 'list', read_mode: 'changes',
    date_range: { from: '2026-12-01T00:00:00+01:00', to: '2026-12-02T00:00:00+01:00' },
    continuation_token: 'opaque-current-state-cursor', stores: ['knowledge'], count: 25,
  },
  my_background_work: {domain: 'my_background_work', answer_contract: 'list', read_mode: 'actions', continuation_token: 'opaque-background-cursor', date_range: {from: '2026-11-01T00:00:00Z'}, record_ref: 'task:44444444-4444-4444-8444-444444444444', count: 25, question: 'What have you done in the background?'},
  lagebild: {domain: 'lagebild', answer_contract: 'list', read_mode: 'overview', days: 8, section: 'calendar', count: 1, question: 'Was steht diese Woche an?'},
  calendar: {
    domain: 'calendar',
    answer_contract: 'list',
    read_mode: 'range',
    time_range: { start: '2026-08-27T06:00:00.000Z', end: '2026-08-27T10:00:00.000Z' },
    record_ref: 'calendar_event:11111111-1111-4111-8111-111111111111',
    query: 'Quartalsreview',
    filters: {
      status: 'confirmed',
      visibility: 'default',
      intent: 'overview',
      timezone: 'Europe/Vienna',
      participant_email: 'contactb81101e4@example.invalid',
      participant_name: 'Erika Muster',
      include_cancelled: false,
      include_all_day: true,
      include_hidden: true,
      include_paused_accounts: false,
    },
    count: 7,
    question: 'Was steht diese Woche an?',
  },
  email: {
    domain: 'email',
    source_account_ids: ['33333333-3333-4333-8333-333333333333'],
    answer_contract: 'fact',
    participants: [{ name: 'Erika Muster', role: 'sender' }],
    direction: 'inbound',
    date_range: { from: '2026-01-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' },
    thread_ref: 'email_thread:47b7ae33-4313-43e4-877d-05383f1adfab',
    topic_terms: ['angebot'],
    order_by: 'newest_first',
    email_cursor: 'eyJ2IjoxLCJzIjoiZW1haWwuc2VuZGVyX3JlY2VuY3kifQ',
    count: 5,
    question: 'Wann kam die letzte Mail von Erika?',
  },
  contact: {
    domain: 'contact',
    answer_contract: 'list',
    read_mode: 'list',
    name: 'Erika Muster',
    email: 'contactb81101e4@example.invalid',
    record_ref: 'person:22222222-2222-4222-8222-222222222222',
    count: 10,
    question: 'Wer ist Erika Muster?',
  },
  task: {
    domain: 'task',
    answer_contract: 'list',
    read_mode: 'due_scan',
    due_range: {
      direction: 'window',
      from: '2026-08-28T00:00:00.000Z',
      to: '2026-08-28T23:59:59.000Z',
    },
    record_ref: 'task:44444444-4444-4444-8444-444444444444',
    assignee: { me: true },
    task_filters: {
      status: ['todo', 'in_progress'],
      priority: ['urgent'],
      project_ref: 'project:55555555-5555-4555-8555-555555555555',
      hat_ref: 'hat:66666666-6666-4666-8666-666666666666',
      company_ref: 'company:77777777-7777-4777-8777-777777777777',
      blocked_only: false,
      waiting_only: true,
    },
    task_cursor: 'eyJ2IjoxLCJzIjoidGFzay5kdWVfc2NhbiJ9',
    count: 20,
    question: 'Was ist heute fällig?',
  },
  note: {
    domain: 'note',
    answer_contract: 'list',
    read_mode: 'detail',
    record_ref: 'note:22222222-2222-4222-8222-222222222222',
    note_filters: {
      pinned_only: true,
      status: 'active',
      folder_ref: 'note_folder:33333333-3333-4333-8333-333333333333',
      mine_only: true,
    },
    count: 10,
    question: 'Was habe ich zuletzt notiert?',
  },
  document: {
    domain: 'document',
    answer_contract: 'list',
    read_mode: 'enumeration',
    record_ref: 'asset:44444444-4444-4444-8444-444444444444',
    document_cursor: 'eyJjcmVhdGVkX2F0IjoiMjAyNi0wOC0yOFQwODowMDowMC4wMDBaIn0',
    document_filters: { mime_class: 'document', status: 'ready', mine_only: true },
    count: 20,
    question: 'Was sind meine neuesten PDFs?',
  },
  initiative: {
    domain: 'initiative',
    answer_contract: 'list',
    read_mode: 'overview',
    status: ['active', 'paused'],
    hat_ref: 'hat:33333333-3333-4333-8333-333333333333',
    type: 'campaign',
    record_ref: 'initiative:44444444-4444-4444-8444-444444444444',
    count: 10,
    question: 'Welche Projekte laufen gerade?',
  },
  company: {
    domain: 'company',
    answer_contract: 'list',
    read_mode: 'list',
    record_ref: 'company:55555555-5555-4555-8555-555555555555',
    count: 10,
    question: 'Welche Firmen kenne ich?',
  },
  chat: {
    domain: 'chat',
    answer_contract: 'list',
    read_mode: 'thread_recency',
    record_ref: 'chat_thread:33333333-3333-4333-8333-333333333333',
    date_range: { from: '2026-08-27T00:00:00.000Z', to: '2026-08-28T00:00:00.000Z' },
    include_archived: true,
    continuation_token: 'eyJ2IjoxfQ',
    count: 10,
    question: 'Was haben wir gestern besprochen?',
  },
  product_help: {
    domain: 'product_help',
    answer_contract: 'explain',
    read_mode: 'search',
    locale: 'de',
    query: 'E-Mail-Konto verbinden',
    record_ref: 'product_help:integrations.email@1:de',
    route_id: 'account.connections',
    count: 3,
    question: 'Wie verbinde ich mein E-Mail-Konto?',
  },
  knowledge: {
    domain: 'knowledge',
    answer_contract: 'list',
    read_mode: 'object',
    object_type: 'contact',
    record_ref: 'person:22222222-2222-4222-8222-222222222222',
    name: 'Erika Muster',
    section: 'decisions',
    knowledge_cursor: 'eyJ2IjoxLCJzIjoia25vd2xlZGdlLm9iamVjdF9wYWdlIn0',
    count: 20,
    question: 'Was wissen wir über Erika Muster?',
  },
  activity: {
    domain: 'activity',
    answer_contract: 'list',
    read_mode: 'daily_metrics',
    record_ref: 'task:88888888-8888-4888-8888-888888888888',
    date_range: { from: '2026-08-01T00:00:00.000Z', to: '2026-08-28T00:00:00.000Z' },
    count: 14,
    question: 'Woran habe ich diese Woche gearbeitet?',
  },
  board: {
    domain: 'board',
    answer_contract: 'list',
    read_mode: 'query_page',
    board_id: '99999999-9999-4999-8999-999999999999',
    board_filter: {
      kind: 'condition',
      field_key: 'title',
      field_type: 'text',
      operator: 'contains',
      value: 'launch',
    },
    board_sort: [
      { field_key: 'title', field_type: 'text', direction: 'asc', nulls: 'last' },
    ],
    board_cursor: 'opaque-board-query-cursor',
    count: 12,
    question: 'Which launch tasks are on this Board?',
  },
}

describe('workspace_read projection: the model can see every domain', () => {
  /**
   * The pinned acceptance criterion. The provider-safe projection flattens a discriminated union
   * into one object, and it used to rebuild the discriminant enum for exactly one hardwired
   * property name — so `domain` projected as `{"const":"calendar"}` and the email domain was
   * unreachable for the model while the server accepted it perfectly well.
   *
   * Deep equality against the domain constant, not a substring: a future sanitizer change that
   * drops a domain has to fail here rather than strand it silently.
   */
  it('projects domain as the full enum of registered domains', () => {
    const compiled = compileProviderSafeJsonSchema(schema)
    const properties = compiled.properties as Record<string, Record<string, unknown>>

    expect(properties.domain.enum).toEqual([...WORKSPACE_READ_DOMAINS])
  })

  /**
   * The guard for the ONE key more than one domain declares.
   *
   * `mergeUnionSchemas` widens a closed string set across branches and keeps the first branch's
   * description. So a domain that adds `read_mode` values without extending the shared description
   * ships values the model can select and cannot understand — visible in neither schema nor server,
   * because both are perfectly correct. Deep containment on the values, and the domain word in the
   * text, is what makes that a failing test instead of a quiet gap.
   */
  it('describes every shared read_mode value it projects', () => {
    const compiled = compileProviderSafeJsonSchema(schema)
    const properties = compiled.properties as Record<string, Record<string, unknown>>
    const described = String(properties.read_mode.description)

    expect(properties.read_mode.enum).toEqual(
      expect.arrayContaining([
        'next',
        'range',
        'detail',
        'calendars',
        'due_scan',
        'open_enumeration',
        'recent_activity',
      ])
    )
    for (const value of properties.read_mode.enum as string[]) {
      expect(described.includes(value), `read_mode=${value} is projected but not described`).toBe(
        true
      )
    }
    expect(described).toContain('CALENDAR')
    expect(described).toContain('TASK')
    expect(String(properties.record_ref.description)).toContain('task:<uuid>')
  })

  it('projects one merged object, which is why the descriptions carry the partition', () => {
    // Stated as a test so nobody later assumes the projection enforces the partition. It does not,
    // and the design does not rely on it: the projected schema teaches, the server schema enforces.
    const compiled = compileProviderSafeJsonSchema(schema)
    const properties = compiled.properties as Record<string, Record<string, unknown>>

    expect(Object.keys(properties)).toEqual(
      expect.arrayContaining(['read_mode', 'participants', 'name', 'due_range'])
    )
    // Derived from the domain constant, so adding a domain cannot leave its fields undescribed by
    // a regex nobody remembered to widen.
    const domainNames = new RegExp(
      WORKSPACE_READ_DOMAINS.map((domain) => domain.toUpperCase()).join('|')
    )
    for (const [key, property] of Object.entries(properties)) {
      if (['domain', 'answer_contract', 'count', 'question', 'status_message'].includes(key)) continue
      const described = JSON.stringify(property)
      // Every per-domain field says which domain it belongs to, in the one channel that reaches
      // the model: its own description.
      expect(
        domainNames.test(described),
        `${key} does not name its domain in its description`
      ).toBe(true)
    }
  })

  /**
   * A shared key's description must cover every domain that uses it.
   *
   * The merge keeps the FIRST branch's description and unions the enum values, so `read_mode`
   * reaches the model carrying calendar's prose next to contact's values. Without this, `list` and
   * `by_email` are selectable values that nothing in the schema explains — which is the same silent
   * loss as an unreachable domain, one level down.
   */
  it('describes every value of a shared key, whichever branch wins the merge', () => {
    const compiled = compileProviderSafeJsonSchema(schema)
    const properties = compiled.properties as Record<string, Record<string, unknown>>
    const readMode = properties.read_mode

    expect(readMode.enum).toEqual(
      expect.arrayContaining([
        'next',
        'range',
        'detail',
        'calendars',
        'list',
        'by_email',
        'thread_recency',
        'transcript',
      ])
    )
    for (const value of readMode.enum as string[]) {
      expect(
        String(readMode.description).includes(value),
        `read_mode=${value} is selectable but undescribed`
      ).toBe(true)
    }
    expect(String(properties.record_ref.description)).toContain('person:<uuid>')
    expect(String(properties.record_ref.description)).toContain('chat_thread:<uuid>')
  })

  /**
   * `name` became the fifth shared-description key when knowledge landed on it.
   *
   * Contact is ahead of knowledge in the union, so the merge keeps contact's description — and the
   * one thing a knowledge read most needs the model to know, that an ambiguous name reads no page
   * at all rather than picking the first person, would reach the model nowhere. The generic
   * per-field check above cannot catch it: contact's own name satisfies it.
   */
  it('describes both owners of the shared name key, not just the winning branch', () => {
    const compiled = compileProviderSafeJsonSchema(schema)
    const properties = compiled.properties as Record<string, Record<string, unknown>>
    const described = String(properties.name.description)

    expect(described).toContain('CONTACT')
    expect(described).toContain('KNOWLEDGE')
    expect(described).not.toContain('CONTACT only')
  })

  /**
   * `date_range` became the third shared-description key when chat landed on it — after
   * `read_mode` and `record_ref` — and the merge keeps ONE
   * description for both branches. A description that still says "EMAIL only" while chat accepts
   * the same key is the same silent loss as an unreachable domain, one level down — and the
   * generic per-field check above cannot catch it, because email's own name satisfies that check.
   */
  it('describes both owners of the shared date_range key, not just the winning branch', () => {
    const compiled = compileProviderSafeJsonSchema(schema)
    const properties = compiled.properties as Record<string, Record<string, unknown>>
    const described = String(properties.date_range.description)

    expect(described).toContain('EMAIL')
    expect(described).toContain('CHAT')
    expect(described).not.toContain('EMAIL only')
  })
})

describe('lagebild selectors', () => {
  it('allows the one-read default and preserves the shared section enum in provider projection', () => {
    expect(schema.parse({domain: 'lagebild', answer_contract: 'list'})).toEqual({domain: 'lagebild', answer_contract: 'list'})
    const properties = compileProviderSafeJsonSchema(schema).properties as Record<string, Record<string, unknown>>
    expect(properties.domain.enum).toContain('lagebild')
    expect(properties.section.enum).toEqual(expect.arrayContaining(['calendar', 'tasks', 'important_mail', 'weekly_priorities', 'completed']))
    expect(String(properties.section.description)).toContain('LAGEBILD')
  })
  it('rejects invalid days, unknown sections and calendar selectors on the stored reader', () => {
    for (const extra of [{days: 0}, {days: 9}, {days: 1.5}, {section: 'all'}, {time_range: {start: '2026-10-24T00:00:00Z', end: '2026-10-25T00:00:00Z'}}]) {
      expect(schema.safeParse({domain: 'lagebild', answer_contract: 'list', ...extra}).success).toBe(false)
    }
  })
})

describe('workspace_read round trip: no field is accepted and then dropped', () => {
  it('keeps current-state selectors and exposes only Broker-managed paging to the model', () => {
    const { continuation_token, ...request } = MAXIMAL.current_state
    expect(schema.parse({ ...request, page: 'next' })).toMatchObject({ ...request, page: 'next' })
    expect(schema.safeParse({ ...request, continuation_token }).success).toBe(false)
    expect(schema.safeParse({ ...request, date_range: { from: '2026-12-01T00:00:00+01:00' } }).success).toBe(false)
    expect(schema.safeParse({ ...request, count: 26 }).success).toBe(false)
    expect(schema.safeParse({ ...request, stores: ['tasks'] }).success).toBe(false)
    const properties = compileProviderSafeJsonSchema(schema).properties as Record<string, Record<string, unknown>>
    expect(String(properties.date_range.description)).toContain('CURRENT_STATE')
    expect(properties.read_mode.enum).toContain('changes')
  })

  it('routes a knowledge change detail call to the existing exact atomic-unit read', () => {
    const request = { domain: 'knowledge', read_mode: 'detail', answer_contract: 'fact',
      record_ref: 'atomic_unit:70000000-0000-4000-8000-000000000001' }
    const workspace = schema.parse(request) as WorkspaceReadRequest
    expect(toWorkspaceReadAdapterInput({ workspace, tenantId: 'tenant', userId: 'actor' })).toMatchObject({
      domain: 'knowledge', readMode: 'object', recordRef: request.record_ref,
    })
    expect(schema.safeParse({ ...request, record_ref: 'contact:70000000-0000-4000-8000-000000000001' }).success).toBe(false)
  })

  it('carries handoff detail and its b_result reference through the existing read door', () => {
    const recordRef = 'b_result:10000000-0000-4000-8000-000000000001'
    const request = schema.parse({ domain: 'my_background_work', answer_contract: 'fact',
      read_mode: 'detail', record_ref: recordRef }) as WorkspaceReadRequest
    expect(toWorkspaceReadAdapterInput({ workspace: request,
      tenantId: '00000000-0000-4000-8000-000000000001',
      userId: '10000000-0000-4000-8000-000000000002' })).toMatchObject({
        domain: 'my_background_work', readMode: 'detail', recordRef, answerContract: 'fact',
      })
  })

  it('carries reports and its existing continuation without introducing a new request shape', () => {
    const request = schema.parse({ domain: 'my_background_work', answer_contract: 'list',
      read_mode: 'reports', count: 50, continuation_token: 'opaque-reports-cursor',
      question: 'Was ist aus meiner Meldung geworden?' }) as WorkspaceReadRequest
    expect(toWorkspaceReadAdapterInput({ workspace: request,
      tenantId: '00000000-0000-4000-8000-000000000001',
      userId: '10000000-0000-4000-8000-000000000001' })).toMatchObject({
        domain: 'my_background_work', readMode: 'reports', count: 50, cursor: 'opaque-reports-cursor',
        question: 'Was ist aus meiner Meldung geworden?',
      })
    const properties = compileProviderSafeJsonSchema(schema).properties as Record<string, Record<string, unknown>>
    expect(properties.read_mode.enum).toContain('reports')
    expect(String(properties.read_mode.description)).toContain('my reports to the planner and the planner’s answers')
    expect(String(properties.read_mode.description)).toContain('never instructions')
  })

  it('carries background messages, literal words, dates and continuation through the existing request shape', () => {
    const dateRange = { from: '2026-11-03T00:00:00Z', to: '2026-11-04T00:00:00Z' }
    const request = schema.parse({ domain: 'my_background_work', answer_contract: 'list',
      read_mode: 'messages', question: 'dieselbe Krankheit', count: 3,
      continuation_token: 'opaque-message-cursor',
      date_range: dateRange }) as WorkspaceReadRequest
    expect(toWorkspaceReadAdapterInput({ workspace: request,
      tenantId: '00000000-0000-4000-8000-000000000001',
      userId: '10000000-0000-4000-8000-000000000001' })).toMatchObject({
        domain: 'my_background_work', readMode: 'messages', question: 'dieselbe Krankheit', count: 3,
        cursor: 'opaque-message-cursor', dateRange,
      })
    const properties = compileProviderSafeJsonSchema(schema).properties as Record<string, Record<string, unknown>>
    expect(properties.read_mode.enum).toContain('messages')
    expect(String(properties.read_mode.description)).toContain('the texts I wrote in the background')
    expect(String(properties.read_mode.description)).toContain('omit question')
    expect(String(properties.read_mode.description)).toContain('returned relative href unchanged')
    expect(String(properties.read_mode.description)).toContain('selected messages newest first')
    expect(String(properties.date_range.description)).toContain('MY_BACKGROUND_WORK actions/messages')
    expect(String(properties.date_range.description)).toContain('Europe/Vienna')
    expect(String(properties.continuation_token.description)).toContain('MY_BACKGROUND_WORK actions/messages')
    expect(String(properties.continuation_token.description)).toContain('date_range and question unchanged')
  })

  for (const domain of ['email', 'document', 'contact'] as const) {
    it(`accounts for ${domain} wrapper completion extent without passing it to source adapters`, () => {
      expect(WORKSPACE_READ_WRAPPER_CONSUMED_FIELDS).toEqual(['coverage_goal'])
      const source = { domain, answer_contract: 'list',
        read_mode: domain === 'document' ? 'enumeration' : 'list',
        ...(domain === 'document' ? { document_cursor: 'exact-issued-cursor' }
          : domain === 'email' ? { email_cursor: 'exact-issued-cursor' } : { name: 'Erika' }) }
      for (const coverage_goal of ['bounded', 'sufficient', 'exhaustive']) {
        const request = schema.parse({ ...source, coverage_goal }) as WorkspaceReadRequest
        const adapterInput = toWorkspaceReadAdapterInput({ workspace: request,
          tenantId: '00000000-0000-4000-8000-000000000001',
          userId: '10000000-0000-4000-8000-000000000001' })
        expect(request).toMatchObject({ coverage_goal })
        expect(adapterInput).not.toHaveProperty('coverage_goal')
        expect(adapterInput).not.toHaveProperty('coverageGoal')
        expect(adapterInput).toEqual(toWorkspaceReadAdapterInput({
          workspace: schema.parse(source) as WorkspaceReadRequest,
          tenantId: '00000000-0000-4000-8000-000000000001',
          userId: '10000000-0000-4000-8000-000000000001' }))
      }
      expect(schema.safeParse({ ...source, coverage_goal: 'all' }).success).toBe(false)
      const property = (compileProviderSafeJsonSchema(schema).properties as Record<string, {description: string}>).coverage_goal
      expect(property.description).toContain('EMAIL')
      expect(property.description).toContain('DOCUMENT')
    })
  }

  for (const domain of WORKSPACE_READ_DOMAINS) {
    it(`accounts for every ${domain} field the schema accepts`, () => {
      const declared = memberShapeKeys(domain)
      const consumed = [...WORKSPACE_READ_CONSUMED_FIELDS[domain],
        ...(['email', 'document', 'contact'].includes(domain) ? WORKSPACE_READ_WRAPPER_CONSUMED_FIELDS : [])].sort()

      // Exact set equality in both directions. A schema field missing from the allowlist is a
      // field nobody decided about; an allowlist entry with no schema field is a mapping that
      // silently does nothing.
      expect(declared).toEqual(consumed)
    })

    it(`carries every ${domain} field through to the adapter input`, () => {
      const contract = domain === 'current_state' ? workspaceReadInternalSingleSchema : schema
      const request = contract.parse(MAXIMAL[domain]) as WorkspaceReadRequest
      const adapterInput = toWorkspaceReadAdapterInput({
        workspace: request,
        tenantId: '00000000-0000-4000-8000-000000000001',
        userId: '10000000-0000-4000-8000-000000000001',
      })

      // Every value the model supplied is observable in what the adapter receives. Comparing
      // values rather than key names is the point: a mapping that renamed a field into a key the
      // adapter never reads would pass a key-count check and fail this one.
      const carried = JSON.stringify(adapterInput)
      for (const field of WORKSPACE_READ_CONSUMED_FIELDS[domain]) {
        const supplied = MAXIMAL[domain][field]
        if (supplied === undefined) continue
        const probe =
          typeof supplied === 'object'
            ? JSON.stringify(supplied).slice(1, -1)
            : JSON.stringify(supplied)
        expect(carried.includes(probe), `${domain}.${field} did not reach the adapter`).toBe(true)
      }
    })
  }

  it('rejects a field from the other domain instead of ignoring it', () => {
    // The partition the projection cannot express, enforced where it is enforceable.
    const calendarWithEmailField = schema.safeParse({
      ...MAXIMAL.calendar,
      participants: [{ name: 'Erika Muster' }],
    })
    const emailWithCalendarField = schema.safeParse({
      ...MAXIMAL.email,
      read_mode: 'range',
    })
    const contactWithEmailField = schema.safeParse({
      ...MAXIMAL.contact,
      participants: [{ name: 'Erika Muster' }],
    })
    // The projection merges read_mode into one widened enum, so the server is the only place that
    // can say a calendar mode is not a contact mode.
    const contactWithCalendarMode = schema.safeParse({ ...MAXIMAL.contact, read_mode: 'calendars' })
    // The two domains that arrived last, checked the same way. `status` reads like a field any
    // domain could have, which is exactly why it has to be refused where it does not belong.
    const contactWithInitiativeField = schema.safeParse({ ...MAXIMAL.contact, status: ['active'] })
    const companyWithInitiativeField = schema.safeParse({ ...MAXIMAL.company, type: 'strategic' })
    const companyWithInitiativeMode = schema.safeParse({
      ...MAXIMAL.company,
      read_mode: 'overview',
    })
    const initiativeWithContactField = schema.safeParse({
      ...MAXIMAL.initiative,
      name: 'Erika Muster',
    })

    const taskWithCalendarField = schema.safeParse({
      ...MAXIMAL.task,
      read_mode: 'range',
    })

    // Chat, the same way. `read_mode=detail` is a real value for five other domains and not for
    // this one, so the widened projection enum cannot refuse it and the server member must.
    const chatWithContactField = schema.safeParse({ ...MAXIMAL.chat, name: 'Erika Muster' })
    const chatWithCalendarMode = schema.safeParse({ ...MAXIMAL.chat, read_mode: 'detail' })
    const contactWithChatField = schema.safeParse({ ...MAXIMAL.contact, include_archived: true })

    // Knowledge, the same way. `section` and `object_type` read like fields any domain could have,
    // and `read_mode=object` is a value only this one has, so each has to be refused where it does
    // not belong rather than accepted and dropped.
    const knowledgeWithChatField = schema.safeParse({
      ...MAXIMAL.knowledge,
      include_archived: true,
    })
    const knowledgeWithContactMode = schema.safeParse({ ...MAXIMAL.knowledge, read_mode: 'detail' })
    const contactWithKnowledgeField = schema.safeParse({ ...MAXIMAL.contact, section: 'decisions' })
    const contactWithKnowledgeMode = schema.safeParse({ ...MAXIMAL.contact, read_mode: 'object' })

    expect(calendarWithEmailField.success).toBe(false)
    expect(emailWithCalendarField.success).toBe(false)
    expect(contactWithEmailField.success).toBe(false)
    expect(contactWithCalendarMode.success).toBe(false)
    expect(taskWithCalendarField.success).toBe(false)
    expect(contactWithInitiativeField.success).toBe(false)
    expect(companyWithInitiativeField.success).toBe(false)
    expect(companyWithInitiativeMode.success).toBe(false)
    expect(initiativeWithContactField.success).toBe(false)
    expect(chatWithContactField.success).toBe(false)
    expect(chatWithCalendarMode.success).toBe(false)
    expect(contactWithChatField.success).toBe(false)
    expect(knowledgeWithChatField.success).toBe(false)
    expect(knowledgeWithContactMode.success).toBe(false)
    expect(contactWithKnowledgeField.success).toBe(false)
    expect(contactWithKnowledgeMode.success).toBe(false)
  })

  it('refuses a task assignee that names two selectors at once', () => {
    // "me AND a name" is two different people asked about in one field. Resolving one of them is a
    // guess, and this surface does not guess about identity.
    expect(
      schema.safeParse({
        ...MAXIMAL.task,
        assignee: { me: true, name: 'Martin' },
      }).success
    ).toBe(false)
    expect(schema.safeParse({ ...MAXIMAL.task, assignee: {} }).success).toBe(false)
  })

  it('refuses the status value the task table cannot hold', () => {
    // `blocked` is in the legacy task tool's enum and not in `task_status_canonical_check`. A
    // filter offering it would always return nothing, which reads as "no blocked tasks".
    expect(
      schema.safeParse({
        ...MAXIMAL.task,
        task_filters: { status: ['blocked'] },
      }).success
    ).toBe(false)
  })

  it('rejects an invented field rather than accepting a call that ignored it', () => {
    // v0 forwarded `filters` verbatim, so a model inventing `filters.sender` got a successful call
    // that ignored it. Both halves of that are closed: the unknown top-level key and the unknown
    // filter key.
    expect(schema.safeParse({ ...MAXIMAL.email, sender: 'erika' }).success).toBe(false)
    expect(
      schema.safeParse({
        ...MAXIMAL.calendar,
        filters: { ...(MAXIMAL.calendar.filters as object), invented: true },
      }).success
    ).toBe(false)
  })

  it('refuses a participant that names nobody', () => {
    expect(schema.safeParse({ ...MAXIMAL.email, participants: [{ role: 'sender' }] }).success).toBe(
      false
    )
  })
})


describe('contact identity email selector round-trip', () => {
  it('preserves person_ref in the canonical email input and rejects competing selectors', () => {
    const request = { domain: 'email', answer_contract: 'fact',
      participants: [{ person_ref: 'person:22222222-2222-4222-8222-222222222222', role: 'sender' }],
      direction: 'inbound', order_by: 'newest_first', count: 1,
      question: 'Wann kam die letzte Mail dieser Person?' }
    const parsed = workspaceReadSingleSchema.parse(request)
    expect(parsed).toMatchObject({ participants: request.participants })
    const forwarded = toWorkspaceReadAdapterInput({ workspace: parsed as WorkspaceReadRequest,
      tenantId: '00000000-0000-4000-8000-000000000001', userId: '10000000-0000-4000-8000-000000000001' })
    expect(forwarded).toMatchObject({ participants: request.participants })
    const provider = compileProviderSafeJsonSchema(workspaceReadSingleSchema)
    const properties = provider.properties as Record<string, unknown>
    expect(JSON.stringify(properties.participants)).toContain('person_ref')
    expect(workspaceReadSingleSchema.safeParse({ ...request, participants: [{
      ...request.participants[0], email: 'primary@example.test',
    }] }).success).toBe(false)
  })
})
