import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

vi.mock('./ActivityEventService', () => ({
  activityEventService: { emitObjectLifecycleEventBestEffort: vi.fn(async () => undefined) },
}))

import type { AIProposalTable, Database } from '../config/database'
import {
  PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA,
  PreparedObjectRegistrationService,
  type PreparedObjectRegistrationResult,
} from './prepared-metadata'
import {
  buildProposalReviewPredictionCapture,
  hashProposalReviewSnapshot,
  ProposalService,
  PROPOSAL_REVIEW_PREDICTION_MAX_INPUT_BYTES,
  PROPOSAL_REVIEW_PREDICTION_OPTIONS,
  PROPOSAL_REVIEW_SNAPSHOT_SCHEMA,
} from './ProposalService'

const proposal: AIProposalTable = {
  id: 'proposal-1',
  interaction_id: 'interaction-1',
  agent_id: 'agent-1',
  hat_id: 'hat-1',
  person_id: null,
  project_id: null,
  company_id: null,
  type: 'action_plan',
  status: 'proposed',
  title: 'Proposal',
  summary: null,
  original_text: 'Create a proposal',
  final_text: null,
  actions: [],
  plan: {},
  source_automation_run_id: null,
  auto_execute: false,
  was_edited: false,
  feedback_notes: null,
  cost_tokens: 0,
  performance_metrics: {},
  accepted_at: null,
  decided_by_user_profile_id: null,
  decided_at: null,
  executed_at: null,
  tenant_id: 'tenant-1',
  created_at: new Date('2026-07-14T00:00:00.000Z'),
  updated_at: new Date('2026-07-14T00:00:00.000Z'),
}
const proposalRevisionToken = '2026-07-14 00:00:00.000000+00'

const createContextIds = {
  tenant: 'tenant-1',
  interaction: 'interaction-1',
  agent: 'agent-1',
  contact: 'contact-1',
  project: 'project-1',
  interactionHat: 'interaction-hat-1',
  projectHat: 'project-hat-1',
}

function proposalCreateContextDb(options: { contactFound: boolean; projectFound: boolean }) {
  const selectFrom = (table: string) => {
    const filters = new Map<string, unknown>()
    const query = {
      select() {
        return query
      },
      where(column: string, _operator: string, value: unknown) {
        filters.set(column, value)
        return query
      },
      async executeTakeFirst() {
        if (
          filters.get('tenant_id') !== createContextIds.tenant ||
          (table === 'interaction' && filters.get('id') !== createContextIds.interaction)
        ) {
          return undefined
        }
        if (table === 'interaction') {
          return {
            id: createContextIds.interaction,
            tenant_id: createContextIds.tenant,
            person_id: null,
            project_id: null,
            hat_id: createContextIds.interactionHat,
          }
        }
        if (table === 'contact') {
          return options.contactFound && filters.get('id') === createContextIds.contact
            ? { id: createContextIds.contact }
            : undefined
        }
        if (table === 'project') {
          return options.projectFound && filters.get('id') === createContextIds.project
            ? { hat_id: createContextIds.projectHat }
            : undefined
        }
        throw new Error(`Unexpected table ${table}`)
      },
    }
    return query
  }
  return { selectFrom } as unknown as Kysely<Database>
}

function resolveCreateContext(
  service: ProposalService,
  db: Kysely<Database>,
  overrides: Partial<{
    interaction_id: string | null
    company_id: string | null
    contact_id: string
    project_id: string
  }> = {}
) {
  const resolve = (
    service as unknown as {
      resolveCreateContext: (
        executor: Kysely<Database>,
        input: {
          tenant_id: string
          interaction_id?: string | null
          company_id?: string | null
          agent_id: string
          contact_id?: string
          project_id?: string
          type: string
          original_text: string
        }
      ) => Promise<{ hatId: string; contactId: string | null; projectId: string | null }>
    }
  ).resolveCreateContext.bind(service)

  return resolve(db, {
    tenant_id: createContextIds.tenant,
    interaction_id: createContextIds.interaction,
    agent_id: createContextIds.agent,
    type: 'action_plan',
    original_text: 'Create a proposal',
    ...overrides,
  })
}

function proposalDb() {
  let currentProposal = { ...proposal }
  let currentRevision = proposalRevisionToken
  const learningEventValues: unknown[] = []
  const select = {
    selectAll() {
      return this
    },
    select() {
      return this
    },
    where() {
      return this
    },
    forUpdate() {
      return this
    },
    async executeTakeFirst() {
      return { ...currentProposal, review_revision_token: currentRevision }
    },
  }
  const update = {
    values: {} as Record<string, unknown>,
    set(values: Record<string, unknown>) {
      this.values = values
      return this
    },
    where() {
      return this
    },
    returningAll() {
      return this
    },
    async executeTakeFirstOrThrow() {
      currentProposal = { ...currentProposal, ...this.values } as AIProposalTable
      currentRevision = '2026-07-14 00:00:00.000001+00'
      return currentProposal
    },
    async execute() {
      currentProposal = { ...currentProposal, ...this.values } as AIProposalTable
      currentRevision = '2026-07-14 00:00:00.000001+00'
      return []
    },
  }
  const transaction = {
    async execute<T>(callback: (trx: unknown) => Promise<T>) {
      return callback(trx)
    },
  }
  const insert = {
    values(values: unknown) {
      learningEventValues.push(values)
      return { async execute() {} }
    },
  }
  const executeQuery = async () => ({
    rows: [{ event_time: '2026-07-14 00:00:00.000002+00' }],
  })
  const trx = {
    selectFrom: () => select,
    updateTable: () => update,
    insertInto: () => insert,
    getExecutor: () => ({
      transformQuery: (query: unknown) => query,
      compileQuery: (query: unknown) => query,
      executeQuery,
    }),
  }
  return Object.assign(
    {
      selectFrom: () => select,
      updateTable: () => update,
      insertInto: () => insert,
      transaction: () => transaction,
    },
    { learningEventValues }
  ) as unknown as Kysely<Database> & { learningEventValues: unknown[] }
}

describe('ProposalService prepared-object lifecycle', () => {
  it('does not resolve an update until canonical prepared-object registration completes', async () => {
    let resolveRegistration!: (result: PreparedObjectRegistrationResult) => void
    const registrationPromise = new Promise<PreparedObjectRegistrationResult>((resolve) => {
      resolveRegistration = resolve
    })
    const registerAIProposalById = vi.fn(() => registrationPromise)
    const service = new ProposalService(proposalDb(), { registerAIProposalById })
    let updateResolved = false

    const update = service.update(proposal.id, { summary: 'Updated proposal' }).then((result) => {
      updateResolved = true
      return result
    })
    await vi.waitFor(() => expect(registerAIProposalById).toHaveBeenCalledOnce())
    expect(updateResolved).toBe(false)

    resolveRegistration({
      schema: PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA,
      status: 'registered',
      tenantId: proposal.tenant_id,
      objectType: 'ai_proposal',
      objectId: proposal.id,
      objectRefId: 'object-ref-1',
    })

    await expect(update).resolves.toMatchObject({
      id: proposal.id,
      summary: 'Updated proposal',
    })
  })

  it('returns the committed mutation and emits a typed registration failure event', async () => {
    const failure: PreparedObjectRegistrationResult = {
      schema: PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA,
      status: 'failed',
      failure: {
        code: 'PREPARED_OBJECT_REGISTRATION_FAILED',
        tenantId: proposal.tenant_id,
        objectType: 'ai_proposal',
        objectId: proposal.id,
        stage: 'deterministic_enrichment_enqueue',
        objectRefId: 'object-ref-1',
        retryable: true,
        message: 'Prepared-object registration or enrichment scheduling failed.',
      },
    }
    const observeFailure = vi.fn()
    const service = new ProposalService(
      proposalDb(),
      { registerAIProposalById: vi.fn(async () => failure) },
      observeFailure
    )

    await expect(
      service.update(proposal.id, { summary: 'Updated proposal' })
    ).resolves.toMatchObject({ id: proposal.id, summary: 'Updated proposal' })
    expect(observeFailure).toHaveBeenCalledWith({
      code: 'PROPOSAL_PREPARED_OBJECT_REGISTRATION_FAILED',
      mutationCommitted: true,
      mutation: 'update',
      tenantId: proposal.tenant_id,
      proposalId: proposal.id,
      failure: failure.failure,
    })
  })

  it('turns an unexpected registrar rejection into the same committed-mutation contract', async () => {
    const observeFailure = vi.fn()
    const service = new ProposalService(
      proposalDb(),
      {
        registerAIProposalById: vi.fn(async () => {
          throw new Error('unexpected registration rejection')
        }),
      },
      observeFailure
    )

    await expect(
      service.update(proposal.id, { summary: 'Updated proposal' })
    ).resolves.toMatchObject({ id: proposal.id, summary: 'Updated proposal' })
    expect(observeFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        mutationCommitted: true,
        mutation: 'update',
        failure: expect.objectContaining({
          code: 'PREPARED_OBJECT_REGISTRATION_FAILED',
          stage: 'registration_contract',
          retryable: true,
        }),
      })
    )
  })

  it('returns and logs a typed failure when the real registrar cannot read its source', async () => {
    const query = {
      selectAll() {
        return this
      },
      where() {
        return this
      },
      async executeTakeFirst() {
        throw new Error('source lookup unavailable')
      },
    }
    const db = { selectFrom: () => query } as unknown as Kysely<Database>
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    try {
      await expect(
        new PreparedObjectRegistrationService(db).registerAIProposalById(
          proposal.tenant_id,
          proposal.id
        )
      ).resolves.toMatchObject({
        schema: PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA,
        status: 'failed',
        failure: {
          code: 'PREPARED_OBJECT_REGISTRATION_FAILED',
          stage: 'source_lookup',
          retryable: true,
        },
      })
      expect(log).toHaveBeenCalledWith(
        '[PreparedObjectRegistrationService] Registration failed',
        expect.objectContaining({
          code: 'PREPARED_OBJECT_REGISTRATION_FAILED',
          stage: 'source_lookup',
        })
      )
    } finally {
      log.mockRestore()
    }
  })
})

describe('ProposalService create context authority', () => {
  it('accepts explicit contact and legacy project identities from the authenticated tenant', async () => {
    const db = proposalCreateContextDb({ contactFound: true, projectFound: true })
    const service = new ProposalService(db, { registerAIProposalById: vi.fn() })

    await expect(
      resolveCreateContext(service, db, {
        contact_id: createContextIds.contact,
        project_id: createContextIds.project,
      })
    ).resolves.toEqual({
      contactId: createContextIds.contact,
      projectId: createContextIds.project,
      hatId: createContextIds.projectHat,
    })
  })

  it('rejects an explicit contact outside the authenticated tenant before insert', async () => {
    const db = proposalCreateContextDb({ contactFound: false, projectFound: true })
    const service = new ProposalService(db, { registerAIProposalById: vi.fn() })

    await expect(
      resolveCreateContext(service, db, { contact_id: createContextIds.contact })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('rejects an explicit project outside the authenticated tenant before Hat fallback', async () => {
    const db = proposalCreateContextDb({ contactFound: true, projectFound: false })
    const service = new ProposalService(db, { registerAIProposalById: vi.fn() })

    await expect(
      resolveCreateContext(service, db, { project_id: createContextIds.project })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
  })

  it('rejects a source-less proposal before resolving fallback ownership', async () => {
    const db = proposalCreateContextDb({ contactFound: true, projectFound: true })
    const service = new ProposalService(db, { registerAIProposalById: vi.fn() })

    await expect(resolveCreateContext(service, db, { interaction_id: null })).rejects.toMatchObject(
      { code: 'VALIDATION_ERROR', statusCode: 400 }
    )
  })
})

describe('ProposalService proposal review source reader', () => {
  it('returns the exact database revision token with a tenant-scoped proposal row', async () => {
    const where = vi.fn(function (this: unknown) {
      return this
    })
    const query = {
      selectAll() {
        return this
      },
      select() {
        return this
      },
      where,
      async executeTakeFirst() {
        return { ...proposal, review_revision_token: proposalRevisionToken }
      },
    }
    const service = new ProposalService(
      { selectFrom: () => query } as unknown as Kysely<Database>,
      { registerAIProposalById: vi.fn() }
    )

    await expect(
      service.getReviewSnapshotForTenant(proposal.id, proposal.tenant_id)
    ).resolves.toEqual({ proposal, revisionToken: proposalRevisionToken })
    expect(where.mock.calls).toEqual([
      ['id', '=', proposal.id],
      ['tenant_id', '=', proposal.tenant_id],
    ])
  })

  it('records content edits as distinct prior/new snapshot learning events in the update transaction', async () => {
    const db = proposalDb()
    const service = new ProposalService(db, { registerAIProposalById: vi.fn() })

    await service.update(proposal.id, {
      final_text: 'Human-edited proposal text',
      title: 'Edited proposal',
      was_edited: true,
    })

    expect(db.learningEventValues).toHaveLength(1)
    const event = db.learningEventValues[0] as {
      event_type: string
      event_family: string
      created_at: unknown
      label_json: Record<string, unknown>
    }
    expect(event).toMatchObject({
      event_family: 'proposal_outcome',
      event_type: 'proposal.edited',
      label_json: {
        proposal_id: proposal.id,
        event_type: 'proposal.edited',
        event_time: '2026-07-14 00:00:00.000002+00',
        prior_snapshot_revision: proposalRevisionToken,
        prior_snapshot_hash: hashProposalReviewSnapshot(proposal, proposalRevisionToken),
        new_snapshot_revision: '2026-07-14 00:00:00.000001+00',
        outcome_class: null,
      },
    })
    expect(event.label_json.new_snapshot_hash).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/))
    expect(event.label_json.new_snapshot_hash).not.toBe(event.label_json.prior_snapshot_hash)
    expect(event.created_at).toBeDefined()
  })

  it('records a distinct content-edit event when one update also transitions proposal status', async () => {
    const db = proposalDb()
    const service = new ProposalService(db, { registerAIProposalById: vi.fn() })

    await service.update(proposal.id, {
      status: 'accepted',
      final_text: 'Accepted with a human-edited text revision',
    })

    const editEvent = db.learningEventValues.find(
      (value) => (value as { event_type?: string }).event_type === 'proposal.edited'
    ) as { label_json: Record<string, unknown> } | undefined
    expect(editEvent?.label_json).toMatchObject({
      prior_snapshot_revision: proposalRevisionToken,
      new_snapshot_revision: '2026-07-14 00:00:00.000001+00',
      outcome_class: null,
    })
    expect(editEvent?.label_json.new_snapshot_hash).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/))
  })
})

describe('proposal review prediction capture contract', () => {
  it('builds a deterministic, tenant-and-viewer-bound pre-choice snapshot', () => {
    const capture = buildProposalReviewPredictionCapture({
      tenantId: proposal.tenant_id,
      userId: 'user-1',
      proposal,
      revisionToken: proposalRevisionToken,
    })

    expect(capture).toMatchObject({
      tenantId: proposal.tenant_id,
      userId: 'user-1',
      proposalId: proposal.id,
      expectedRevision: proposalRevisionToken,
      expectedSourceHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      decisionContextHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      situation: {
        schema: PROPOSAL_REVIEW_SNAPSHOT_SCHEMA,
        channel: 'ai_proposal',
        proposal_revision: proposalRevisionToken,
        proposal: {
          id: proposal.id,
          status: 'proposed',
          title: proposal.title,
          original_text: proposal.original_text,
          final_text: proposal.final_text,
          actions: proposal.actions,
          plan: proposal.plan,
          updated_at_revision: proposalRevisionToken,
        },
      },
      options: PROPOSAL_REVIEW_PREDICTION_OPTIONS,
      objectRefs: [`ai_proposal:${proposal.id}`],
    })
    expect(capture.sourceRefs[0]).toMatch(
      new RegExp(`^ai_proposal_revision:${proposal.id}:${proposalRevisionToken}:[a-f0-9]{64}$`)
    )
    expect(capture.expectedSourceHash).toBe(capture.decisionContextHash)
    expect(capture.idempotencyKey).toContain(capture.decisionContextHash)
    expect(capture.situation).not.toHaveProperty('actual_choice')
    expect(capture.situation).not.toHaveProperty('predicted_choice')
    expect(
      buildProposalReviewPredictionCapture({
        tenantId: proposal.tenant_id,
        userId: 'user-1',
        proposal,
        revisionToken: proposalRevisionToken,
      })
    ).toEqual(capture)
  })

  it('changes identity when the reviewer or any decision-visible proposal content changes', () => {
    const base = buildProposalReviewPredictionCapture({
      tenantId: proposal.tenant_id,
      userId: 'user-1',
      proposal,
      revisionToken: proposalRevisionToken,
    })
    const differentViewer = buildProposalReviewPredictionCapture({
      tenantId: proposal.tenant_id,
      userId: 'user-2',
      proposal,
      revisionToken: proposalRevisionToken,
    })
    const editedProposal = buildProposalReviewPredictionCapture({
      tenantId: proposal.tenant_id,
      userId: 'user-1',
      proposal: { ...proposal, final_text: 'A committed revision' },
      revisionToken: proposalRevisionToken,
    })

    expect(differentViewer.decisionContextHash).not.toBe(base.decisionContextHash)
    expect(editedProposal.decisionContextHash).not.toBe(base.decisionContextHash)
    expect(differentViewer.idempotencyKey).not.toBe(base.idempotencyKey)
    expect(editedProposal.idempotencyKey).not.toBe(base.idempotencyKey)
  })

  it('rejects proposals outside the authenticated tenant or no longer open for review', () => {
    expect(() =>
      buildProposalReviewPredictionCapture({
        tenantId: 'another-tenant',
        userId: 'user-1',
        proposal,
        revisionToken: proposalRevisionToken,
      })
    ).toThrow(/tenant-bound viewer/)
    expect(() =>
      buildProposalReviewPredictionCapture({
        tenantId: proposal.tenant_id,
        userId: 'user-1',
        proposal: { ...proposal, status: 'accepted' },
        revisionToken: proposalRevisionToken,
      })
    ).toThrow(/still proposed/)
    expect(() =>
      buildProposalReviewPredictionCapture({
        tenantId: proposal.tenant_id,
        userId: 'user-1',
        proposal: {
          ...proposal,
          original_text: 'x'.repeat(PROPOSAL_REVIEW_PREDICTION_MAX_INPUT_BYTES),
        },
        revisionToken: proposalRevisionToken,
      })
    ).toThrow(/complete-context bound/)
  })
})


describe('9.12 mail proposal persistence boundary', () => {
  it('creates a suggested reply as proposal text without an outbound draft', async () => {
    const inserted: string[] = []
    const statements: unknown[] = []
    const source = proposalCreateContextDb({ contactFound: true, projectFound: true })
    let content: Record<string, unknown> = {}
    const insert = { values(value: Record<string, unknown>) { content = value; return insert },
      returningAll() { return insert },
      async execute() { return [] },
      async executeTakeFirstOrThrow() { return { ...proposal, ...content } } }
    const transaction = {
      selectFrom: source.selectFrom.bind(source),
      insertInto(table: string) { inserted.push(table); return insert },
      getExecutor: () => ({ transformQuery: (query: unknown) => query,
        compileQuery: (query: unknown) => query,
        executeQuery: async (query: unknown) => { statements.push(query); return { rows: [{ event_time: '2026-11-03 00:00:00+00' }] } } }),
    }
    const db = { transaction: () => ({ execute: async (run: (tx: unknown) => unknown) => run(transaction) }) }
    const service = new ProposalService(db as unknown as Kysely<Database>, {
      registerAIProposalById: vi.fn(async () => ({ status: 'registered' } as unknown as PreparedObjectRegistrationResult)),
    })
    const result = await service.create({ tenant_id: createContextIds.tenant,
      interaction_id: createContextIds.interaction, agent_id: createContextIds.agent,
      type: 'draft_reply', original_text: 'Antwortvorschlag: Dienstag um 14 Uhr passt.',
      auto_execute: false })
    expect(result.original_text).toBe('Antwortvorschlag: Dienstag um 14 Uhr passt.')
    expect(inserted).toEqual(['ai_proposal', 'timeline_event'])
    expect(JSON.stringify(statements)).not.toContain('outbound_draft')
  })
})
