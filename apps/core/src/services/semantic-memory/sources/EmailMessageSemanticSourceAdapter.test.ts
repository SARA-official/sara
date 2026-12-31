import { describe, expect, it, vi } from 'vitest'

import {
  deriveEmailMessageSemanticSourceHash,
  deriveEmailMessageLegacyBodySourceHash,
  deriveEmailMessageSubjectGenerationHash,
  EMAIL_MESSAGE_DISCOVERY_LOOKBACK_MS,
  EMAIL_MESSAGE_DISCOVERY_POLICY_HASH,
  EMAIL_MESSAGE_DISCOVERY_POLICY_REVISION,
  EmailMessageSemanticSourceAdapter,
  EmailMessageSemanticSourceAdapterError,
  type EmailMessageDiscoveryCandidate,
  type EmailMessageDiscoveryRecord,
  type EmailMessageSemanticSourceRepositoryPort,
  type EmailMessageSemanticSourceTriggerPort,
} from './EmailMessageSemanticSourceAdapter'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-222222222222'
const MESSAGE_ID = '22222222-2222-4222-8222-222222222222'
const THREAD_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444'
const OBJECT_REF_ID = '55555555-5555-4555-8555-555555555555'
const CONTAINER_ID = '66666666-6666-4666-8666-666666666666'
const SECOND_CONTAINER_ID = '77777777-7777-4777-8777-777777777777'
const SECOND_MESSAGE_ID = '88888888-8888-4888-8888-888888888888'
const CLEAN_BODY_HASH = 'a'.repeat(64)
const POLICY_HASH = 'b'.repeat(64)
const SCAN_FLOOR = new Date('2026-08-07T09:00:00.000Z')
const OCCURRED_AT = new Date('2026-08-07T09:15:00.000Z')

function createMessage(
  overrides: Partial<EmailMessageDiscoveryRecord> = {}
): EmailMessageDiscoveryRecord {
  return {
    id: MESSAGE_ID,
    tenantId: TENANT_ID,
    threadObjectId: THREAD_ID,
    sourceProvider: 'google',
    sourceAccountId: ACCOUNT_ID,
    sourceObjectId: 'provider-message-object-1',
    providerMessageId: 'provider-message-id-1',
    externalContainerIds: [CONTAINER_ID, SECOND_CONTAINER_ID],
    subjectGenerationHash: deriveEmailMessageSubjectGenerationHash('Original subject'),
    cleanBodyGenerationHash: CLEAN_BODY_HASH,
    envelopeParticipants: [
      { role: 'sender', addressNorm: 'sender@example.com' },
      { role: 'to', addressNorm: 'recipient@example.com' },
    ],
    direction: 'inbound',
    receivedAt: OCCURRED_AT,
    sentAt: new Date('2026-08-07T09:14:00.000Z'),
    ingestedAt: new Date('2026-08-07T09:16:00.000Z'),
    sourceUpdatedAt: new Date('2026-08-07T09:13:00.000Z'),
    sourceDeleted: false,
    noAiUsage: false,
    ...overrides,
  }
}

function createCandidate(
  input: {
    message?: EmailMessageDiscoveryRecord
    messageOverrides?: Partial<EmailMessageDiscoveryRecord>
    candidateOverrides?: Partial<EmailMessageDiscoveryCandidate>
    objectRefOverrides?: Record<string, unknown>
    withoutObjectRef?: boolean
  } = {}
): EmailMessageDiscoveryCandidate {
  const message = input.message ?? createMessage(input.messageOverrides)
  const occurredAt = message.sentAt ?? message.receivedAt ?? message.ingestedAt
  const cursorAt = message.sourceUpdatedAt > occurredAt ? message.sourceUpdatedAt : occurredAt
  return {
    tenantId: message.tenantId,
    sourceId: message.id,
    cursorAt,
    discoveryCursorAt: cursorAt,
    message,
    objectRef: input.withoutObjectRef
      ? null
      : {
          id: OBJECT_REF_ID,
          tenantId: message.tenantId,
          objectType: 'email_message',
          objectId: message.id,
          sourceAccountId: message.sourceAccountId,
          sourceHash: deriveEmailMessageSemanticSourceHash(message),
          sourceVersion: 1,
          deleted: message.sourceDeleted,
          noAiUsage: message.noAiUsage,
          ...input.objectRefOverrides,
        },
    admissionPolicyRevision: 'tenant-email-policy.v3',
    admissionPolicyHash: POLICY_HASH,
    ...input.candidateOverrides,
  }
}

function createHarness(
  input: {
    tenantIds?: readonly string[]
    candidates?: readonly EmailMessageDiscoveryCandidate[]
  } = {}
) {
  const repository: EmailMessageSemanticSourceRepositoryPort = {
    listCurrentEnabledIncludeRuleTenantIds: vi
      .fn()
      .mockResolvedValue(input.tenantIds ?? [TENANT_ID]),
    hasCurrentEnabledIncludeRuleForTenant: vi.fn().mockResolvedValue(true),
    readCurrentEnabledIncludePolicy: vi.fn().mockResolvedValue({
      revision: 'tenant-email-policy.v3',
      hash: POLICY_HASH,
      historyStartAt: SCAN_FLOOR,
      historyEndAt: null,
      unboundedHistory: false,
    }),
    readCurrentEnabledIncludeCandidates: vi.fn().mockResolvedValue(input.candidates ?? []),
  }
  const trigger: EmailMessageSemanticSourceTriggerPort = {
    dispatch: vi.fn(),
  }
  return {
    adapter: new EmailMessageSemanticSourceAdapter(repository, trigger),
    repository,
    trigger,
  }
}

describe('EmailMessageSemanticSourceAdapter', () => {
  it('declares bounded missed-hook recovery without claiming historical backfill', () => {
    const { adapter } = createHarness()

    expect(adapter.sourceFamily).toBe('email_message')
    expect(adapter.admissionPolicyRevision).toBe(EMAIL_MESSAGE_DISCOVERY_POLICY_REVISION)
    expect(adapter.admissionPolicyHash).toBe(EMAIL_MESSAGE_DISCOVERY_POLICY_HASH)
    expect(adapter.lookbackMs).toBe(EMAIL_MESSAGE_DISCOVERY_LOOKBACK_MS)
    expect('backfillHorizonMs' in adapter).toBe(false)
  })

  it('lists only the scoped tenant from the current enabled include-rule repository read', async () => {
    const { adapter, repository, trigger } = createHarness({
      tenantIds: [TENANT_ID, OTHER_TENANT_ID],
    })

    await expect(
      adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 999, tenantIds: [TENANT_ID] })
    ).resolves.toEqual([TENANT_ID])
    expect(repository.listCurrentEnabledIncludeRuleTenantIds).toHaveBeenCalledWith({
      sourceFamily: 'email_message',
      scanFloorAt: SCAN_FLOOR,
      tenantIds: [TENANT_ID],
      limit: 25,
    })
    expect(repository.readCurrentEnabledIncludeCandidates).not.toHaveBeenCalled()
    expect(trigger.dispatch).not.toHaveBeenCalled()
  })

  it('normalizes an explicit empty scope before any policy or source read', async () => {
    const { adapter, repository } = createHarness()

    await expect(
      adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 25, tenantIds: [] })
    ).resolves.toEqual([])
    expect(repository.listCurrentEnabledIncludeRuleTenantIds).not.toHaveBeenCalled()
    expect(repository.readCurrentEnabledIncludeCandidates).not.toHaveBeenCalled()
  })

  it('rejects invalid, duplicate, unsorted, and over-limit tenant repository results', async () => {
    const duplicate = createHarness({ tenantIds: [TENANT_ID, TENANT_ID] })
    await expect(
      duplicate.adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 2 })
    ).rejects.toMatchObject({ code: 'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID' })

    const unsorted = createHarness({ tenantIds: [OTHER_TENANT_ID, TENANT_ID] })
    await expect(
      unsorted.adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 2 })
    ).rejects.toBeInstanceOf(EmailMessageSemanticSourceAdapterError)

    const invalid = createHarness({ tenantIds: ['not-a-tenant'] })
    await expect(
      invalid.adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 1 })
    ).rejects.toMatchObject({ code: 'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID' })

    const overflow = createHarness({ tenantIds: [TENANT_ID, OTHER_TENANT_ID] })
    await expect(
      overflow.adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 1 })
    ).rejects.toMatchObject({ code: 'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID' })
  })

  it('reads a bounded keyset page ordered by coalesced message time and stable id', async () => {
    const first = createCandidate({
      messageOverrides: {
        receivedAt: null,
        sentAt: null,
        ingestedAt: OCCURRED_AT,
      },
    })
    const secondMessage = createMessage({
      id: SECOND_MESSAGE_ID,
      receivedAt: null,
      sentAt: OCCURRED_AT,
      ingestedAt: new Date('2026-08-07T09:20:00.000Z'),
      sourceObjectId: 'provider-message-object-2',
      providerMessageId: 'provider-message-id-2',
    })
    const second = createCandidate({
      message: secondMessage,
      objectRefOverrides: { id: '99999999-9999-4999-8999-999999999999' },
    })
    const { adapter, repository } = createHarness({ candidates: [first, second] })

    await expect(
      adapter.readCandidates({
        tenantId: TENANT_ID,
        scanFloorAt: SCAN_FLOOR,
        cursorAt: new Date('2026-08-07T09:10:00.000Z'),
        cursorSourceId: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        limit: 999,
      })
    ).resolves.toEqual([first, second])
    expect(repository.readCurrentEnabledIncludeCandidates).toHaveBeenCalledWith({
      sourceFamily: 'email_message',
      tenantId: TENANT_ID,
      scanFloorAt: SCAN_FLOOR,
      cursorAt: new Date('2026-08-07T09:10:00.000Z'),
      cursorSourceId: '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      orderBy: 'coalesced_message_time_source_id_asc',
      limit: 101,
    })
  })

  it('returns an empty page without candidate reads for an explicitly scoped ineligible tenant', async () => {
    const { adapter, repository, trigger } = createHarness({ candidates: [createCandidate()] })
    vi.mocked(repository.hasCurrentEnabledIncludeRuleForTenant).mockResolvedValue(false)

    await expect(
      adapter.readCandidates({
        tenantId: TENANT_ID,
        scanFloorAt: SCAN_FLOOR,
        cursorAt: null,
        cursorSourceId: null,
        limit: 1,
      })
    ).resolves.toEqual([])
    expect(repository.hasCurrentEnabledIncludeRuleForTenant).toHaveBeenCalledWith({
      sourceFamily: 'email_message',
      tenantId: TENANT_ID,
      current: true,
      enabled: true,
      admissionAction: 'include',
    })
    expect(repository.readCurrentEnabledIncludeCandidates).not.toHaveBeenCalled()
    expect(trigger.dispatch).not.toHaveBeenCalled()
  })

  it('fails closed when an include rule disappears between tenant listing and candidate reading', async () => {
    const { adapter, repository, trigger } = createHarness({ candidates: [createCandidate()] })

    await expect(adapter.listTenantIds({ scanFloorAt: SCAN_FLOOR, limit: 1 })).resolves.toEqual([
      TENANT_ID,
    ])
    vi.mocked(repository.hasCurrentEnabledIncludeRuleForTenant).mockResolvedValue(false)

    await expect(
      adapter.readCandidates({
        tenantId: TENANT_ID,
        scanFloorAt: SCAN_FLOOR,
        cursorAt: null,
        cursorSourceId: null,
        limit: 1,
      })
    ).resolves.toEqual([])
    expect(repository.hasCurrentEnabledIncludeRuleForTenant).toHaveBeenCalledTimes(1)
    expect(repository.readCurrentEnabledIncludeCandidates).not.toHaveBeenCalled()
    expect(trigger.dispatch).not.toHaveBeenCalled()
  })

  it('accepts the exact lifecycle cursor when a canonical update follows occurrence time', async () => {
    const sourceUpdatedAt = new Date('2026-08-07T09:20:00.000Z')
    const candidate = createCandidate({ messageOverrides: { sourceUpdatedAt } })
    const { adapter } = createHarness({ candidates: [candidate] })

    await expect(
      adapter.readCandidates({
        tenantId: TENANT_ID,
        scanFloorAt: SCAN_FLOOR,
        cursorAt: null,
        cursorSourceId: null,
        limit: 1,
      })
    ).resolves.toMatchObject([{ sourceId: MESSAGE_ID, cursorAt: sourceUpdatedAt }])
  })

  it.each([
    ['a late verdict', '2026-08-07T09:29:00.000Z', '2026-08-07T09:30:00.000Z'],
    ['a replay', '2026-08-07T09:30:00.000Z', '2026-08-07T09:30:00.001Z'],
  ])('advances to the repository discovery position for %s', async (_reason, previous, projected) => {
    const discoveryCursorAt = new Date(projected)
    const candidate = createCandidate({
      candidateOverrides: { cursorAt: discoveryCursorAt, discoveryCursorAt },
    })
    const { adapter, repository, trigger } = createHarness({ candidates: [candidate] })
    vi.mocked(trigger.dispatch).mockResolvedValue({
      status: 'queued',
      preparedJobId: 'prepared-job-1',
      requirementId: 'requirement-1',
      policyRevision: candidate.admissionPolicyRevision,
      policyHash: candidate.admissionPolicyHash,
      idempotent: false,
    })
    const scan = { tenantId: TENANT_ID, scanFloorAt: SCAN_FLOOR, limit: 1 }
    const [discovered] = await adapter.readCandidates({
      ...scan,
      cursorAt: new Date(previous),
      cursorSourceId: SECOND_MESSAGE_ID,
    })

    expect(discovered.cursorAt).toEqual(discoveryCursorAt)
    await expect(adapter.dispatch(discovered)).resolves.toEqual({ status: 'queued', idempotent: false })

    vi.mocked(repository.readCurrentEnabledIncludeCandidates).mockResolvedValueOnce([])
    await expect(adapter.readCandidates({
      ...scan, cursorAt: discovered.cursorAt, cursorSourceId: discovered.sourceId,
    })).resolves.toEqual([])
    expect(repository.readCurrentEnabledIncludeCandidates).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursorAt: discoveryCursorAt, cursorSourceId: MESSAGE_ID })
    )
  })

  it('rejects incomplete cursors, over-limit pages, and nonascending keyset results', async () => {
    const incomplete = createHarness()
    await expect(
      incomplete.adapter.readCandidates({
        tenantId: TENANT_ID,
        scanFloorAt: SCAN_FLOOR,
        cursorAt: OCCURRED_AT,
        cursorSourceId: null,
        limit: 1,
      })
    ).rejects.toMatchObject({ code: 'EMAIL_MESSAGE_DISCOVERY_INPUT_INVALID' })

    const repeated = createCandidate()
    const nonascending = createHarness({ candidates: [repeated, repeated] })
    await expect(
      nonascending.adapter.readCandidates({
        tenantId: TENANT_ID,
        scanFloorAt: SCAN_FLOOR,
        cursorAt: null,
        cursorSourceId: null,
        limit: 2,
      })
    ).rejects.toMatchObject({ code: 'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID' })

    const overflow = createHarness({ candidates: [createCandidate(), createCandidate()] })
    await expect(
      overflow.adapter.readCandidates({
        tenantId: TENANT_ID,
        scanFloorAt: SCAN_FLOOR,
        cursorAt: null,
        cursorSourceId: null,
        limit: 1,
      })
    ).rejects.toMatchObject({ code: 'EMAIL_MESSAGE_DISCOVERY_REPOSITORY_CONTRACT_INVALID' })
  })

  it('binds the source hash to canonical ids, clean-body generation, exact envelope, direction, and time', () => {
    const baseline = createMessage()
    const baselineHash = deriveEmailMessageSemanticSourceHash(baseline)
    const changes: EmailMessageDiscoveryRecord[] = [
      createMessage({ sourceProvider: 'microsoft' }),
      createMessage({ sourceObjectId: 'provider-message-object-changed' }),
      createMessage({ providerMessageId: 'provider-message-id-changed' }),
      createMessage({ cleanBodyGenerationHash: 'c'.repeat(64) }),
      createMessage({
        envelopeParticipants: [
          { role: 'sender', addressNorm: 'sender@example.com' },
          { role: 'cc', addressNorm: 'other@example.com' },
        ],
      }),
      createMessage({ direction: 'outbound' }),
      createMessage({ sentAt: new Date('2026-08-07T09:14:01.000Z') }),
    ]

    expect(changes.map(deriveEmailMessageSemanticSourceHash)).not.toContain(baselineHash)
    expect(
      deriveEmailMessageSemanticSourceHash(
        createMessage({ sourceUpdatedAt: new Date('2026-08-07T09:20:00.000Z') })
      )
    ).toBe(baselineHash)
  })

  it('keeps discovery records content-free and bounded to provenance metadata', () => {
    const message = createMessage()

    expect(Object.keys(message)).not.toEqual(
      expect.arrayContaining([
        'bodyText',
        'bodyHtml',
        'bodyCleanText',
        'raw',
        'rawHeaders',
        'subject',
        'log',
      ])
    )
    expect(message.envelopeParticipants).toHaveLength(2)
    expect(message.externalContainerIds).toHaveLength(2)
  })

  it.each([
    ['tenant drift', { candidateOverrides: { tenantId: OTHER_TENANT_ID } }],
    ['message identity drift', { candidateOverrides: { sourceId: SECOND_MESSAGE_ID } }],
    ['cursor drift', { candidateOverrides: { cursorAt: new Date('2026-08-07T09:15:01.000Z') } }],
    ['a discovery position before the message lifecycle', {
      candidateOverrides: { cursorAt: SCAN_FLOOR, discoveryCursorAt: SCAN_FLOOR },
    }],
    ['object-ref tenant drift', { objectRefOverrides: { tenantId: OTHER_TENANT_ID } }],
    ['object-ref identity drift', { objectRefOverrides: { id: 'not-an-object-ref' } }],
    ['object-ref type drift', { objectRefOverrides: { objectType: 'email_thread' } }],
    ['object-ref id drift', { objectRefOverrides: { objectId: SECOND_MESSAGE_ID } }],
    ['account drift', { objectRefOverrides: { sourceAccountId: SECOND_MESSAGE_ID } }],
    ['source hash drift', { objectRefOverrides: { sourceHash: 'c'.repeat(64) } }],
    ['source deletion drift', { objectRefOverrides: { deleted: true } }],
    ['no-AI drift', { objectRefOverrides: { noAiUsage: true } }],
    ['policy hash invalid', { candidateOverrides: { admissionPolicyHash: 'not-a-hash' } }],
  ] as const)(
    'fails %s before dispatch without invoking the shared trigger',
    async (_label, overrides) => {
      const { adapter, trigger } = createHarness()
      const candidate = createCandidate(overrides as Parameters<typeof createCandidate>[0])

      await expect(adapter.dispatch(candidate)).resolves.toEqual({
        status: 'failed',
        idempotent: false,
        reason: 'EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID',
      })
      expect(trigger.dispatch).not.toHaveBeenCalled()
    }
  )

  it('rejects invalid container and envelope identity during candidate reads', async () => {
    const baseline = createCandidate()
    const invalidContainers: EmailMessageDiscoveryCandidate = {
      ...baseline,
      message: {
        ...baseline.message,
        externalContainerIds: [SECOND_CONTAINER_ID, CONTAINER_ID],
      },
    }
    const invalidEnvelope: EmailMessageDiscoveryCandidate = {
      ...baseline,
      message: {
        ...baseline.message,
        envelopeParticipants: [
          { role: 'sender', addressNorm: 'Sender@example.com' },
          { role: 'to', addressNorm: 'recipient@example.com' },
        ],
      },
    }

    for (const candidate of [invalidContainers, invalidEnvelope]) {
      const { adapter } = createHarness({ candidates: [candidate] })
      await expect(
        adapter.readCandidates({
          tenantId: TENANT_ID,
          scanFloorAt: SCAN_FLOOR,
          cursorAt: null,
          cursorSourceId: null,
          limit: 1,
        })
      ).rejects.toMatchObject({ code: 'EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID' })
    }
  })

  it.each([false, true])(
    'dispatches only through the shared trigger and preserves queued idempotency=%s',
    async (idempotent) => {
      const candidate = createCandidate()
      const { adapter, trigger } = createHarness()
      vi.mocked(trigger.dispatch).mockResolvedValue({
        status: 'queued',
        preparedJobId: 'prepared-job-1',
        requirementId: 'requirement-1',
        policyRevision: candidate.admissionPolicyRevision,
        policyHash: candidate.admissionPolicyHash,
        idempotent,
      })

      await expect(adapter.dispatch(candidate)).resolves.toEqual({ status: 'queued', idempotent })
      expect(trigger.dispatch).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        sourceFamily: 'email_message',
        sourceObjectId: MESSAGE_ID,
        priorityClass: expect.stringMatching(/^p[12]$/),
      })
    }
  )

  it('dispatches a valid message candidate before an exact object ref exists', async () => {
    const candidate = createCandidate({ withoutObjectRef: true })
    const { adapter, trigger } = createHarness()
    vi.mocked(trigger.dispatch).mockResolvedValue({
      status: 'queued',
      preparedJobId: '99999999-9999-4999-8999-999999999999',
      requirementId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      policyRevision: candidate.admissionPolicyRevision,
      policyHash: candidate.admissionPolicyHash,
      idempotent: false,
    })

    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'queued',
      idempotent: false,
    })
  })

  it('returns an explicit terminal deleted skip rather than a missing-ref failure', async () => {
    const { adapter, trigger } = createHarness()
    vi.mocked(trigger.dispatch).mockResolvedValue({ status: 'skipped', reason: 'source_deleted' })
    await expect(adapter.dispatch(createCandidate())).resolves.toEqual({
      status: 'skipped', idempotent: false, reason: 'EMAIL_MESSAGE_SOURCE_DELETED',
    })
  })

  it('lets discovery advance past an identical already scheduled generation', async () => {
    const { adapter, trigger } = createHarness()
    vi.mocked(trigger.dispatch).mockResolvedValue({ status: 'skipped', reason: 'source_already_scheduled' })
    await expect(adapter.dispatch(createCandidate())).resolves.toEqual({
      status: 'skipped', idempotent: true,
    })
  })

  it('advances honest source reasons but holds stale policy and system failures', async () => {
    const candidate = createCandidate()
    const outcomes = [
      [
        {
          status: 'queued' as const,
          preparedJobId: 'prepared-job-1',
          requirementId: 'requirement-1',
          policyRevision: 'stale-policy.v1',
          policyHash: candidate.admissionPolicyHash,
          idempotent: false,
        },
        'EMAIL_MESSAGE_ADMISSION_POLICY_CHANGED',
      ],
      [
        { status: 'skipped' as const, reason: 'source_missing' as const },
        'EMAIL_MESSAGE_ADMISSION_SOURCE_MISSING',
      ],
      [
        { status: 'skipped' as const, reason: 'source_invalid' as const },
        'EMAIL_MESSAGE_ADMISSION_SOURCE_INVALID',
      ],
      [
        { status: 'skipped' as const, reason: 'object_ref_missing' as const },
        'EMAIL_MESSAGE_ADMISSION_OBJECT_REF_MISSING',
      ],
      [
        { status: 'skipped' as const, reason: 'adapter_inactive' as const },
        'EMAIL_MESSAGE_ADMISSION_ADAPTER_INACTIVE',
      ],
      [
        { status: 'failed' as const, reason: 'source_or_policy_drift' as const, retryable: false },
        'SOURCE_STATE_CHANGED',
      ],
      [
        { status: 'failed' as const, reason: 'registration_failed' as const, retryable: true },
        'SOURCE_SYSTEM_FAILURE',
      ],
    ] as const

    for (const [result, reason] of outcomes) {
      const { adapter, trigger } = createHarness()
      vi.mocked(trigger.dispatch).mockResolvedValue(result)
      await expect(adapter.dispatch(candidate)).resolves.toEqual({
        status: result.status === 'skipped' || reason === 'SOURCE_STATE_CHANGED' ? 'skipped' : 'failed',
        idempotent: false,
        reason,
      })
    }

    const thrown = createHarness()
    vi.mocked(thrown.trigger.dispatch).mockRejectedValue(new Error('synthetic trigger failure'))
    await expect(thrown.adapter.dispatch(candidate)).resolves.toEqual({
      status: 'failed',
      idempotent: false,
      reason: 'SOURCE_SYSTEM_FAILURE',
    })
  })

  it('preserves the shared trigger policy denial for a NoAI message', async () => {
    const candidate = createCandidate({ messageOverrides: { noAiUsage: true } })
    const { adapter, trigger } = createHarness()
    vi.mocked(trigger.dispatch).mockResolvedValue({ status: 'skipped', reason: 'policy_denied' })

    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'skipped',
      idempotent: false, reason: 'SOURCE_POLICY_BLOCKED',
    })
  })

  it.each([
    ['pending', 'EMAIL_MESSAGE_GATE_PENDING'],
    ['noise', 'EMAIL_MESSAGE_VERDICT_NOISE'],
    ['drop', 'EMAIL_MESSAGE_GATE_DROPPED'],
    ['quarantine', 'EMAIL_MESSAGE_GATE_QUARANTINED'],
    ['review_fallback', 'EMAIL_MESSAGE_GATE_REVIEW_REQUIRED'],
    ['bulk', 'EMAIL_MESSAGE_GATE_BULK'],
  ] as const)('preserves stored inbound gate %s as the exact source reason', async (inboundGate, reason) => {
    const { adapter, trigger } = createHarness()
    vi.mocked(trigger.dispatch).mockResolvedValue({ status: 'skipped', reason: 'policy_denied', inboundGate })
    await expect(adapter.dispatch(createCandidate())).resolves.toEqual({
      status: 'skipped', idempotent: false, reason,
    })
    expect(trigger.dispatch).toHaveBeenCalledTimes(1)
  })
})

describe('exact subject generation identity', () => {
  it('limits legacy identity to the old body contract without qualifying subject context', () => {
    const original = createMessage()
    const changedSubject = createMessage({
      subjectGenerationHash: deriveEmailMessageSubjectGenerationHash('Changed subject'),
    })
    const legacyHash = deriveEmailMessageLegacyBodySourceHash(original)
    expect(deriveEmailMessageLegacyBodySourceHash(changedSubject)).toBe(legacyHash)
    expect(deriveEmailMessageSemanticSourceHash(changedSubject)).not.toBe(
      deriveEmailMessageSemanticSourceHash(original)
    )
    expect(deriveEmailMessageSemanticSourceHash(original)).not.toBe(legacyHash)
    expect(
      deriveEmailMessageLegacyBodySourceHash(
        createMessage({ cleanBodyGenerationHash: 'f'.repeat(64) })
      )
    ).not.toBe(legacyHash)
  })

  it('binds every subject byte and distinguishes missing, empty and whitespace subjects', () => {
    const subjects = [null, '', ' ', 'Decision approved', 'Decision approved ']
    const hashes = subjects.map((subject) =>
      deriveEmailMessageSemanticSourceHash(
        createMessage({
          subjectGenerationHash: deriveEmailMessageSubjectGenerationHash(subject),
        })
      )
    )
    expect(new Set(hashes).size).toBe(subjects.length)
  })
})
