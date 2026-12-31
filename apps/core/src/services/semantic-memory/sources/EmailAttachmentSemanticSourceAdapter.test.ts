import { describe, expect, it, vi } from 'vitest'

import {
  assetVersionSourceFingerprint,
  buildPreparedAssetReadinessIdentity,
  PREPARED_ASSET_ALGORITHM_VERSIONS,
  PREPARED_ASSET_CONFIG_VERSIONS,
  type PreparedAssetReadiness,
  type PreparedAssetReadinessState,
} from '../../prepared-work/PreparedAssetReadinessService'
import {
  EmailAttachmentSemanticSourceAdapter,
  deriveEmailAttachmentSemanticSourceHash,
  type EmailAttachmentIncludeRuleScope,
  type EmailAttachmentPolicySnapshot,
  type EmailAttachmentSemanticSourceRecord,
  type EmailAttachmentSemanticSourceRepositoryPort,
  type EmailAttachmentSemanticSourceTriggerPort,
  type EmailAttachmentPreparedAssetReadinessPort,
  type EmailAttachmentPreparationState,
} from './EmailAttachmentSemanticSourceAdapter'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const THIRD_TENANT = '33333333-3333-4333-8333-333333333333'
const WORKSPACE = '00000000-0000-0000-0000-000000000000'
const ATTACHMENT = '44444444-4444-4444-8444-444444444444'
const ATTACHMENT_REF = '55555555-5555-4555-8555-555555555555'
const MESSAGE = '66666666-6666-4666-8666-666666666666'
const MESSAGE_REF = '77777777-7777-4777-8777-777777777777'
const ACCOUNT = '88888888-8888-4888-8888-888888888888'
const OTHER_ACCOUNT = '99999999-9999-4999-8999-999999999999'
const CONTAINER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ASSET = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ASSET_VERSION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const SEGMENT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const PAGE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const TABLE = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const RULE = '12121212-1212-4212-8212-121212121212'
const JOB = '13131313-1313-4313-8313-131313131313'
const REQUIREMENT = '14141414-1414-4414-8414-141414141414'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const POLICY_REVISION = `rules.sha256:${HASH_C}`
const NOW = new Date('2026-08-07T08:00:00.000Z')

function includeRule(
  overrides: Partial<EmailAttachmentIncludeRuleScope> = {}
): EmailAttachmentIncludeRuleScope {
  return {
    ruleId: RULE,
    isCurrent: true,
    sourceFamily: 'email_attachment',
    enabled: true,
    admissionAction: 'include',
    sourceObjectRefId: null,
    sourceAccountId: null,
    externalContainerId: null,
    partyRole: 'any',
    partyMatchType: null,
    partyMatchValueNorm: null,
    direction: 'any',
    historyStartAt: null,
    historyEndAt: null,
    includeAttachments: true,
    attachmentMimeAllowlist: ['application/pdf'],
    maxAttachmentBytes: 5_000_000,
    ...overrides,
  }
}

function policy(
  tenantId = TENANT,
  rules: readonly EmailAttachmentIncludeRuleScope[] = [includeRule()],
  overrides: Partial<EmailAttachmentPolicySnapshot> = {}
): EmailAttachmentPolicySnapshot {
  return {
    tenantId,
    policyRevision: POLICY_REVISION,
    policyHash: HASH_C,
    rules,
    ...overrides,
  }
}

function sourceRecord(
  overrides: Partial<EmailAttachmentSemanticSourceRecord> = {}
): EmailAttachmentSemanticSourceRecord {
  const base: EmailAttachmentSemanticSourceRecord = {
    tenantId: TENANT,
    sourceObjectId: ATTACHMENT,
    sourceProvider: 'microsoft',
    providerAttachmentId: 'provider-attachment-1',
    attachmentChecksum: HASH_A,
    attachmentVersion: 3,
    sourceAccountId: ACCOUNT,
    workspaceKey: WORKSPACE,
    scopeKind: 'tenant',
    ownerUserId: null,
    mime: 'application/pdf',
    byteSize: 2048,
    cursorAt: NOW,
    sourceHash: HASH_A,
    noAiUsage: false,
    deletedAt: null,
    processingOutcome: 'eligible_unprocessed',
    objectRef: null,
    parentMessage: {
      tenantId: TENANT,
      messageObjectId: MESSAGE,
      messageObjectRefId: MESSAGE_REF,
      sourceAccountId: ACCOUNT,
      externalContainerIds: [CONTAINER],
      direction: 'inbound',
      occurredAt: new Date('2026-08-07T07:59:00.000Z'),
      parties: [
        { role: 'sender', emailNorm: 'sender@example.com' },
        { role: 'recipient', emailNorm: 'recipient@example.com' },
      ],
      noAiUsage: false,
      deletedAt: null,
    },
    assetChain: {
      state: 'available',
      tenantId: TENANT,
      assetId: ASSET,
      assetVersionId: ASSET_VERSION,
      assetVersionNumber: 4,
      assetVersionChecksum: HASH_A,
      assetVersionTextHash: HASH_B,
      extractedTextSource: 'ocr',
    },
    layoutTableState: 'complete',
    evidenceLocators: [
      {
        kind: 'text_segment',
        tenantId: TENANT,
        assetVersionId: ASSET_VERSION,
        segmentObjectId: SEGMENT,
        segmentIndex: 0,
        charStart: 0,
        charEnd: 120,
        textHash: HASH_B,
      },
      {
        kind: 'page',
        tenantId: TENANT,
        assetVersionId: ASSET_VERSION,
        pageObjectId: PAGE,
        pageNumber: 1,
        region: { x: 1, y: 2, width: 30, height: 10 },
        textHash: HASH_B,
      },
      {
        kind: 'table',
        tenantId: TENANT,
        assetVersionId: ASSET_VERSION,
        tableObjectId: TABLE,
        rowKey: 'row-1',
        columnKey: 'amount',
        textHash: HASH_B,
      },
    ],
    sourceAvailability: { state: 'complete' },
  }
  const merged = { ...base, ...overrides }
  const sourceHash =
    overrides.sourceHash ??
    deriveEmailAttachmentSemanticSourceHash({
      tenantId: merged.tenantId,
      sourceObjectId: merged.sourceObjectId,
      sourceProvider: merged.sourceProvider,
      providerAttachmentId: merged.providerAttachmentId!,
      attachmentChecksum: merged.attachmentChecksum!,
      attachmentVersion: merged.attachmentVersion!,
      sourceAccountId: merged.sourceAccountId,
      parentMessageObjectId: merged.parentMessage.messageObjectId,
      assetChain: merged.assetChain,
    })
  return {
    ...merged,
    sourceHash,
    objectRef:
      overrides.objectRef === undefined
        ? {
            id: ATTACHMENT_REF,
            tenantId: merged.tenantId,
            objectType: 'email_attachment',
            objectId: merged.sourceObjectId,
            sourceHash,
            sourceVersion: 5,
            noAiUsage: merged.noAiUsage,
            deletedAt: merged.deletedAt,
          }
        : overrides.objectRef,
  }
}

function ready(
  source = sourceRecord(),
  state: PreparedAssetReadinessState = 'ready_reusable'
): PreparedAssetReadiness {
  if (source.assetChain.state !== 'available') throw new Error('test fixture requires asset chain')
  const sourceFingerprint = assetVersionSourceFingerprint({
    assetVersionId: source.assetChain.assetVersionId,
    versionNumber: source.assetChain.assetVersionNumber,
    checksum: source.assetChain.assetVersionChecksum,
  })
  return {
    identity: buildPreparedAssetReadinessIdentity({
      tenantId: source.tenantId,
      assetId: source.assetChain.assetId,
      assetVersionId: source.assetChain.assetVersionId,
      assetVersionNumber: source.assetChain.assetVersionNumber,
      requirement: 'segments',
      variant: 'segments',
      algorithmVersion: PREPARED_ASSET_ALGORITHM_VERSIONS.segments,
      configVersion: PREPARED_ASSET_CONFIG_VERSIONS.segments,
      sourceFingerprint,
    }),
    state,
    artifactRefs: state === 'ready_reusable' ? [`asset_text_segment:${SEGMENT}`] : [],
    artifactFingerprint: state === 'ready_reusable' ? HASH_B : null,
    observedAlgorithmVersion:
      state === 'ready_reusable' ? PREPARED_ASSET_ALGORITHM_VERSIONS.segments : null,
    observedConfigVersion:
      state === 'ready_reusable' ? PREPARED_ASSET_CONFIG_VERSIONS.segments : null,
    observedSourceFingerprint: state === 'ready_reusable' ? sourceFingerprint : null,
    quality: null,
    reason: state === 'ready_reusable' ? 'exact_fixed_point_reusable' : `fixture_${state}`,
  }
}

function dependencies(
  options: {
    source?: EmailAttachmentSemanticSourceRecord
    policy?: EmailAttachmentPolicySnapshot
  } = {}
) {
  const source = options.source ?? sourceRecord()
  const currentPolicy = options.policy ?? policy()
  const repository: EmailAttachmentSemanticSourceRepositoryPort = {
    listCurrentPolicySnapshots: vi.fn(async () => [currentPolicy]),
    readCandidates: vi.fn(async () => [source]),
    readCurrent: vi.fn(async () => ({ source, policy: currentPolicy })),
  }
  const trigger: EmailAttachmentSemanticSourceTriggerPort = {
    dispatch: vi.fn(async () => ({
      status: 'queued' as const,
      preparedJobId: JOB,
      requirementId: REQUIREMENT,
      policyRevision: currentPolicy.policyRevision,
      policyHash: currentPolicy.policyHash,
      idempotent: false,
    })),
  }
  const readiness: EmailAttachmentPreparedAssetReadinessPort = {
    resolve: vi.fn(async () => ready(source)),
  }
  return { source, policy: currentPolicy, repository, trigger, readiness }
}

async function oneCandidate(deps: ReturnType<typeof dependencies>) {
  const adapter = new EmailAttachmentSemanticSourceAdapter(
    deps.repository,
    deps.trigger,
    deps.readiness
  )
  const candidates = await adapter.readCandidates({
    tenantId: TENANT,
    scanFloorAt: new Date('2026-08-07T07:30:00.000Z'),
    cursorAt: null,
    cursorSourceId: null,
    limit: 10,
  })
  expect(candidates).toHaveLength(1)
  return { adapter, candidate: candidates[0]! }
}

describe('EmailAttachmentSemanticSourceAdapter', () => {
  it('retains an invalid row as a reason and continues with the next canonical source', async () => {
    const deps = dependencies()
    vi.mocked(deps.repository.readCandidates).mockResolvedValueOnce([
      { tenantId: TENANT, sourceObjectId: '34343434-3434-4434-8434-343434343434',
        cursorAt: new Date(NOW.getTime() - 1), skipReason: 'EMAIL_ATTACHMENT_CANONICAL_METADATA_INCOMPLETE' },
      deps.source,
    ])
    const adapter = new EmailAttachmentSemanticSourceAdapter(deps.repository, deps.trigger, deps.readiness)
    const rows = await adapter.readCandidates({ tenantId: TENANT, scanFloorAt: new Date(NOW.getTime() - 1000),
      cursorAt: null, cursorSourceId: null, limit: 2 })
    expect(rows).toHaveLength(2)
    await expect(adapter.dispatch(rows[0]!)).resolves.toMatchObject({ status: 'skipped',
      reason: 'EMAIL_ATTACHMENT_CANONICAL_METADATA_INCOMPLETE' })
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
    await expect(adapter.dispatch(rows[1]!)).resolves.toMatchObject({ status: 'queued' })
  })

  it('holds a structured readiness infrastructure error instead of turning it into a source reason', async () => {
    const deps = dependencies()
    vi.mocked(deps.readiness.resolve).mockRejectedValueOnce(Object.assign(new Error('database unavailable'), { code: '08006' }))
    const { adapter, candidate } = await oneCandidate(deps)
    await expect(adapter.dispatch(candidate)).resolves.toMatchObject({ status: 'failed', reason: 'SOURCE_INFRASTRUCTURE_UNAVAILABLE' })
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('continues discovery idempotently for an already scheduled or terminal generation', async () => {
    const deps = dependencies()
    vi.mocked(deps.trigger.dispatch).mockResolvedValueOnce({
      status: 'skipped', reason: 'source_already_scheduled',
    })
    const { adapter, candidate } = await oneCandidate(deps)
    await expect(adapter.dispatch(candidate)).resolves.toEqual({ status: 'skipped', idempotent: true })
  })

  it('skips an authoritative deleted generation without turning it into a missing-ref failure', async () => {
    const deps = dependencies()
    const { adapter, candidate } = await oneCandidate(deps)
    vi.mocked(deps.trigger.dispatch).mockResolvedValue({ status: 'skipped', reason: 'source_deleted' })
    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'skipped', idempotent: false, reason: 'EMAIL_ATTACHMENT_SOURCE_DELETED',
    })
  })
  it('lists tenants only from current enabled include attachment rules intersected with scope', async () => {
    const deps = dependencies()
    vi.mocked(deps.repository.listCurrentPolicySnapshots).mockResolvedValueOnce([
      policy(TENANT, [includeRule({ sourceAccountId: ACCOUNT })]),
      policy(OTHER_TENANT, [
        includeRule({ ruleId: '15151515-1515-4515-8515-151515151515', enabled: false }),
      ]),
      policy(THIRD_TENANT, [
        includeRule({
          ruleId: '16161616-1616-4616-8616-161616161616',
          sourceAccountId: OTHER_ACCOUNT,
        }),
      ]),
    ])
    const adapter = new EmailAttachmentSemanticSourceAdapter(
      deps.repository,
      deps.trigger,
      deps.readiness,
      { scope: { tenantIds: [TENANT, THIRD_TENANT], sourceAccountIds: [ACCOUNT] } }
    )

    await expect(adapter.listTenantIds({ scanFloorAt: NOW, limit: 25 })).resolves.toEqual([TENANT])
    expect(deps.repository.listCurrentPolicySnapshots).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceFamily: 'email_attachment',
        currentOnly: true,
        enabledOnly: true,
        admissionAction: 'include',
        attachmentInclusion: 'not_disabled',
      })
    )
    expect(deps.repository.readCandidates).not.toHaveBeenCalled()
    expect(deps.readiness.resolve).not.toHaveBeenCalled()
    expect(adapter).not.toHaveProperty('backfillHorizonMs')
  })

  it('intersects an explicit requested tenant scope before policy or source reads', async () => {
    const deps = dependencies()
    const adapter = new EmailAttachmentSemanticSourceAdapter(
      deps.repository,
      deps.trigger,
      deps.readiness
    )

    await expect(
      adapter.listTenantIds({ scanFloorAt: NOW, limit: 25, tenantIds: [] })
    ).resolves.toEqual([])
    expect(deps.repository.listCurrentPolicySnapshots).not.toHaveBeenCalled()
    expect(deps.repository.readCandidates).not.toHaveBeenCalled()
  })

  it('does not read attachment work when no eligible current include policy remains', async () => {
    const deps = dependencies({
      policy: policy(TENANT, [includeRule({ admissionAction: 'exclude' })]),
    })
    const adapter = new EmailAttachmentSemanticSourceAdapter(
      deps.repository,
      deps.trigger,
      deps.readiness
    )

    await expect(
      adapter.readCandidates({
        tenantId: TENANT,
        scanFloorAt: new Date('2026-08-07T07:30:00.000Z'),
        cursorAt: null,
        cursorSourceId: null,
        limit: 10,
      })
    ).resolves.toEqual([])
    expect(deps.repository.readCandidates).not.toHaveBeenCalled()
    expect(deps.repository.readCurrent).not.toHaveBeenCalled()
    expect(deps.readiness.resolve).not.toHaveBeenCalled()
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('fences a direct explicit-tenant read before any attachment, asset, or readiness read', async () => {
    const deps = dependencies()
    vi.mocked(deps.repository.listCurrentPolicySnapshots).mockResolvedValueOnce([])
    const adapter = new EmailAttachmentSemanticSourceAdapter(
      deps.repository,
      deps.trigger,
      deps.readiness
    )

    await expect(
      adapter.readCandidates({
        tenantId: TENANT,
        scanFloorAt: new Date('2026-08-07T07:30:00.000Z'),
        cursorAt: null,
        cursorSourceId: null,
        limit: 10,
      })
    ).resolves.toEqual([])
    expect(deps.repository.listCurrentPolicySnapshots).toHaveBeenCalledWith({
      sourceFamily: 'email_attachment',
      currentOnly: true,
      enabledOnly: true,
      admissionAction: 'include',
      attachmentInclusion: 'not_disabled',
      tenantIds: [TENANT],
      limit: 1,
    })
    expect(deps.repository.readCandidates).not.toHaveBeenCalled()
    expect(deps.repository.readCurrent).not.toHaveBeenCalled()
    expect(deps.readiness.resolve).not.toHaveBeenCalled()
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('returns an empty page when an eligible rule disappears after tenant discovery', async () => {
    const deps = dependencies()
    vi.mocked(deps.repository.listCurrentPolicySnapshots)
      .mockResolvedValueOnce([deps.policy])
      .mockResolvedValueOnce([])
    const adapter = new EmailAttachmentSemanticSourceAdapter(
      deps.repository,
      deps.trigger,
      deps.readiness
    )

    await expect(adapter.listTenantIds({ scanFloorAt: NOW, limit: 25 })).resolves.toEqual([TENANT])
    await expect(
      adapter.readCandidates({
        tenantId: TENANT,
        scanFloorAt: new Date('2026-08-07T07:30:00.000Z'),
        cursorAt: null,
        cursorSourceId: null,
        limit: 10,
      })
    ).resolves.toEqual([])
    expect(deps.repository.readCandidates).not.toHaveBeenCalled()
    expect(deps.repository.readCurrent).not.toHaveBeenCalled()
    expect(deps.readiness.resolve).not.toHaveBeenCalled()
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('fails closed on an over-broad scoped policy result before reading attachment work', async () => {
    const deps = dependencies()
    vi.mocked(deps.repository.listCurrentPolicySnapshots).mockResolvedValueOnce([
      policy(OTHER_TENANT),
    ])
    const adapter = new EmailAttachmentSemanticSourceAdapter(
      deps.repository,
      deps.trigger,
      deps.readiness
    )

    await expect(
      adapter.readCandidates({
        tenantId: TENANT,
        scanFloorAt: new Date('2026-08-07T07:30:00.000Z'),
        cursorAt: null,
        cursorSourceId: null,
        limit: 10,
      })
    ).rejects.toMatchObject({ code: 'EMAIL_ATTACHMENT_POLICY_INVALID' })
    expect(deps.repository.readCandidates).not.toHaveBeenCalled()
    expect(deps.repository.readCurrent).not.toHaveBeenCalled()
    expect(deps.readiness.resolve).not.toHaveBeenCalled()
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('admits an immutable version with exact text hash and no byte checksum', async () => {
    const base = sourceRecord()
    if (base.assetChain.state !== 'available') throw new Error('fixture chain unavailable')
    const source = sourceRecord({ attachmentChecksum: null,
      assetChain: { ...base.assetChain, assetVersionChecksum: null } })
    const deps = dependencies({ source })
    const { adapter, candidate } = await oneCandidate(deps)
    await expect(adapter.dispatch(candidate)).resolves.toEqual({ status: 'queued', idempotent: false })
    expect(deps.trigger.dispatch).toHaveBeenCalledOnce()
  })

  it('does not accept missing text identity when the byte checksum is absent', async () => {
    const base = sourceRecord()
    if (base.assetChain.state !== 'available') throw new Error('fixture chain unavailable')
    const source = sourceRecord({ attachmentChecksum: null,
      assetChain: { ...base.assetChain, assetVersionChecksum: null, assetVersionTextHash: null,
        extractedTextSource: null } })
    const deps = dependencies({ source })
    const { adapter, candidate } = await oneCandidate(deps)
    await expect(adapter.dispatch(candidate)).resolves.toMatchObject({ status: 'skipped', reason: 'EMAIL_ATTACHMENT_SOURCE_INVALID' })
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('binds the source hash to provider, attachment, asset-version, and extracted-text identity', () => {
    const source = sourceRecord()
    if (source.assetChain.state !== 'available') throw new Error('fixture chain unavailable')
    if (
      source.providerAttachmentId === null ||
      source.attachmentChecksum === null ||
      source.attachmentVersion === null
    ) {
      throw new Error('EMAIL_ATTACHMENT_HASH_FIXTURE_IDENTITY_MISSING')
    }
    const base: Parameters<typeof deriveEmailAttachmentSemanticSourceHash>[0] = {
      tenantId: source.tenantId,
      sourceObjectId: source.sourceObjectId,
      sourceProvider: source.sourceProvider,
      providerAttachmentId: source.providerAttachmentId,
      attachmentChecksum: source.attachmentChecksum,
      attachmentVersion: source.attachmentVersion,
      sourceAccountId: source.sourceAccountId,
      parentMessageObjectId: source.parentMessage.messageObjectId,
      assetChain: source.assetChain,
    }
    const changedInputs: Parameters<typeof deriveEmailAttachmentSemanticSourceHash>[0][] = [
      { ...base, providerAttachmentId: 'provider-attachment-2' },
      { ...base, attachmentChecksum: HASH_B },
      { ...base, attachmentVersion: 4 },
      { ...base, assetChain: { ...source.assetChain, assetId: OTHER_ACCOUNT } },
      { ...base, assetChain: { ...source.assetChain, assetVersionId: OTHER_ACCOUNT } },
      { ...base, assetChain: { ...source.assetChain, assetVersionNumber: 5 } },
      { ...base, assetChain: { ...source.assetChain, assetVersionTextHash: HASH_A } },
    ]
    const changed = changedInputs.map(deriveEmailAttachmentSemanticSourceHash)

    expect(new Set([source.sourceHash, ...changed]).size).toBe(changed.length + 1)
  })

  it('returns an independent exact attachment generation without content concatenation', async () => {
    const deps = dependencies()
    const { candidate } = await oneCandidate(deps)

    expect(candidate).toMatchObject({
      tenantId: TENANT,
      sourceId: ATTACHMENT,
      source: {
        sourceObjectId: ATTACHMENT,
        objectRef: { id: ATTACHMENT_REF, objectType: 'email_attachment', sourceVersion: 5 },
        parentMessage: {
          messageObjectId: MESSAGE,
          messageObjectRefId: MESSAGE_REF,
          sourceAccountId: ACCOUNT,
          externalContainerIds: [CONTAINER],
        },
        assetChain: {
          assetId: ASSET,
          assetVersionId: ASSET_VERSION,
          assetVersionNumber: 4,
          assetVersionTextHash: HASH_B,
        },
      },
    })
    if (!('source' in candidate)) throw new Error('fixture source missing')
    expect(candidate.source.evidenceLocators.map((locator) => locator.kind)).toEqual([
      'text_segment',
      'page',
      'table',
    ])
    expect(JSON.stringify(candidate)).not.toMatch(/body|text_plain|content_text/i)
    expect(deps.repository.readCandidates).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT,
        policyRevision: POLICY_REVISION,
        policyHash: HASH_C,
        eligibleRules: [expect.objectContaining({ sourceFamily: 'email_attachment' })],
      })
    )
  })

  it('fails candidate reads on parent admission scope or source-hash drift', async () => {
    const wrongAccount = sourceRecord({
      sourceAccountId: OTHER_ACCOUNT,
      parentMessage: {
        ...sourceRecord().parentMessage,
        sourceAccountId: OTHER_ACCOUNT,
      },
    })
    const scoped = dependencies({
      source: wrongAccount,
      policy: policy(TENANT, [includeRule({ sourceAccountId: ACCOUNT })]),
    })
    await expect(oneCandidate(scoped)).rejects.toMatchObject({
      code: 'EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH',
    })

    const badHash = dependencies({ source: sourceRecord({ sourceHash: HASH_A }) })
    const rejected = await oneCandidate(badHash)
    await expect(rejected.adapter.dispatch(rejected.candidate)).resolves.toMatchObject({
      status: 'skipped', reason: 'EMAIL_ATTACHMENT_SOURCE_HASH_MISMATCH',
    })
  })

  it('requires exact account, container, direction, date, and party admission identity', async () => {
    const exactRule = includeRule({
      sourceAccountId: ACCOUNT,
      externalContainerId: CONTAINER,
      partyRole: 'sender',
      partyMatchType: 'exact_email',
      partyMatchValueNorm: 'sender@example.com',
      direction: 'inbound',
      historyStartAt: '2026-08-01T00:00:00.000Z',
      historyEndAt: '2026-08-31T23:59:59.000Z',
    })
    await expect(
      oneCandidate(dependencies({ policy: policy(TENANT, [exactRule]) }))
    ).resolves.toBeDefined()

    const wrongParty = sourceRecord({
      parentMessage: {
        ...sourceRecord().parentMessage,
        parties: [{ role: 'sender', emailNorm: 'someone-else@example.com' }],
      },
    })
    await expect(
      oneCandidate(dependencies({ source: wrongParty, policy: policy(TENANT, [exactRule]) }))
    ).rejects.toMatchObject({ code: 'EMAIL_ATTACHMENT_SOURCE_SCOPE_MISMATCH' })
  })

  it('reuses exact native or OCR preparation and carries locator metadata to the trigger boundary', async () => {
    const deps = dependencies()
    const { adapter, candidate } = await oneCandidate(deps)

    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'queued',
      idempotent: false,
    })
    expect(deps.repository.readCurrent).toHaveBeenCalledTimes(2)
    expect(deps.readiness.resolve).toHaveBeenCalledTimes(1)
    expect(deps.readiness.resolve).toHaveBeenCalledWith({
      tenantId: TENANT,
      assetId: ASSET,
      assetVersionId: ASSET_VERSION,
      requirement: 'segments',
      sourceFingerprint: HASH_A,
    })
    expect(deps.trigger.dispatch).toHaveBeenCalledWith({
      tenantId: TENANT,
      sourceFamily: 'email_attachment',
      sourceObjectId: ATTACHMENT,
      preparation: expect.objectContaining({
        state: 'ready_reusable',
        reusedTextSource: 'ocr',
        artifactRefs: [`asset_text_segment:${SEGMENT}`],
        layoutTableState: 'complete',
        evidenceLocators: 'source' in candidate ? candidate.source.evidenceLocators : [],
      }),
    })
  })

  it.each<{
    readinessState: PreparedAssetReadinessState
    expected: EmailAttachmentPreparationState
  }>([
    { readinessState: 'missing', expected: 'missing' },
    { readinessState: 'in_progress', expected: 'in_progress' },
    { readinessState: 'stale', expected: 'stale' },
    { readinessState: 'failed_retryable', expected: 'failed_retryable' },
    { readinessState: 'blocked_unsupported', expected: 'blocked_unsupported' },
  ])('carries $readinessState readiness as $expected without scheduling work', async (entry) => {
    const deps = dependencies()
    vi.mocked(deps.readiness.resolve).mockResolvedValueOnce(
      ready(deps.source, entry.readinessState)
    )
    const { adapter, candidate } = await oneCandidate(deps)

    await expect(adapter.dispatch(candidate)).resolves.toMatchObject({ status: 'queued' })
    expect(deps.trigger.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        preparation: expect.objectContaining({ state: entry.expected }),
      })
    )
  })

  it('advances only a stable metadata-only attachment, never a changed source or policy', async () => {
    const source: EmailAttachmentSemanticSourceRecord = {
      ...sourceRecord(),
      assetChain: { state: 'unavailable', reason: 'asset_link_missing' },
      sourceAvailability: { state: 'incomplete', reason: 'asset_link_missing' },
      sourceHash: null, objectRef: null, evidenceLocators: [],
      providerAttachmentId: null, attachmentChecksum: null, attachmentVersion: null,
      processingOutcome: 'failed_terminal', layoutTableState: 'unavailable',
    }
    const ports = dependencies({ source })
    const { adapter, candidate } = await oneCandidate(ports)
    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'skipped', idempotent: false, reason: 'EMAIL_ATTACHMENT_ASSET_LINK_MISSING',
    })
    expect(ports.trigger.dispatch).not.toHaveBeenCalled()
    expect(ports.readiness.resolve).not.toHaveBeenCalled()
    vi.mocked(ports.repository.readCurrent).mockResolvedValue({ source: sourceRecord(), policy: policy() })
    await expect(adapter.dispatch(candidate)).resolves.toMatchObject({
      status: 'skipped', reason: 'SOURCE_STATE_CHANGED',
    })
  })

  it('distinguishes unavailable chains and partial layout/table coverage', async () => {
    const unavailableSource = sourceRecord({
      assetChain: { state: 'unavailable', reason: 'asset_link_missing' },
      layoutTableState: 'unavailable',
      evidenceLocators: [],
      objectRef: null,
    })
    const unavailable = dependencies({ source: unavailableSource })
    const unavailableCandidate = await oneCandidate(unavailable)
    await expect(
      unavailableCandidate.adapter.dispatch(unavailableCandidate.candidate)
    ).resolves.toEqual({
      status: 'skipped',
      idempotent: false,
      reason: 'EMAIL_ATTACHMENT_TEXT_CHAIN_INCOMPLETE',
    })
    expect(unavailable.readiness.resolve).not.toHaveBeenCalled()
    expect(unavailable.trigger.dispatch).not.toHaveBeenCalled()

    const missingPreparedSource = dependencies()
    vi.mocked(missingPreparedSource.readiness.resolve).mockRejectedValueOnce(
      new Error('PREPARED_ASSET_SOURCE_NOT_FOUND')
    )
    const missingPreparedCandidate = await oneCandidate(missingPreparedSource)
    await missingPreparedCandidate.adapter.dispatch(missingPreparedCandidate.candidate)
    expect(missingPreparedSource.trigger.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        preparation: expect.objectContaining({ state: 'unavailable' }),
      })
    )

    const partialSource = sourceRecord({ layoutTableState: 'partial' })
    const partial = dependencies({ source: partialSource })
    const partialCandidate = await oneCandidate(partial)
    await partialCandidate.adapter.dispatch(partialCandidate.candidate)
    expect(partial.trigger.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        preparation: expect.objectContaining({
          state: 'partial_layout_table',
          layoutTableState: 'partial',
        }),
      })
    )
  })

  it('persists repository incompleteness as terminal discovery work without restarting OCR', async () => {
    const incompleteSource: EmailAttachmentSemanticSourceRecord = {
      ...sourceRecord(),
      providerAttachmentId: null,
      attachmentChecksum: null,
      attachmentVersion: null,
      sourceHash: null,
      processingOutcome: 'failed_terminal',
      objectRef: null,
      assetChain: { state: 'unavailable', reason: 'extracted_text_unavailable' },
      layoutTableState: 'unavailable',
      evidenceLocators: [],
      sourceAvailability: { state: 'incomplete', reason: 'extracted_text_unavailable' },
    }
    const deps = dependencies({ source: incompleteSource })
    const { adapter, candidate } = await oneCandidate(deps)

    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'skipped',
      idempotent: false,
      reason: 'EMAIL_ATTACHMENT_EXTRACTED_TEXT_UNAVAILABLE',
    })
    expect(deps.readiness.resolve).not.toHaveBeenCalled()
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('fails without trigger dispatch when source, tenant, policy, or asset-chain identity drifts', async () => {
    const deps = dependencies()
    const { adapter, candidate } = await oneCandidate(deps)
    const changedChain = sourceRecord({
      assetChain: {
        state: 'available',
        tenantId: TENANT,
        assetId: ASSET,
        assetVersionId: ASSET_VERSION,
        assetVersionNumber: 4,
        assetVersionChecksum: HASH_A,
        assetVersionTextHash: HASH_A,
        extractedTextSource: 'ocr',
      },
    })
    vi.mocked(deps.repository.readCurrent).mockResolvedValueOnce({
      source: changedChain,
      policy: deps.policy,
    })

    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'skipped',
      idempotent: false,
      reason: 'SOURCE_STATE_CHANGED',
    })
    expect(deps.readiness.resolve).not.toHaveBeenCalled()
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()

    const afterReadiness = dependencies()
    const second = await oneCandidate(afterReadiness)
    vi.mocked(afterReadiness.repository.readCurrent)
      .mockResolvedValueOnce({ source: afterReadiness.source, policy: afterReadiness.policy })
      .mockResolvedValueOnce({
        source: afterReadiness.source,
        policy: policy(TENANT, [includeRule()], { policyHash: HASH_A }),
      })
    await expect(second.adapter.dispatch(second.candidate)).resolves.toMatchObject({
      status: 'skipped',
      reason: 'SOURCE_STATE_CHANGED',
    })
    expect(afterReadiness.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('fails closed when readiness resolves a different tenant or immutable asset version', async () => {
    const deps = dependencies()
    const mismatched = ready(deps.source)
    vi.mocked(deps.readiness.resolve).mockResolvedValueOnce({
      ...mismatched,
      identity: { ...mismatched.identity, tenantId: OTHER_TENANT },
    })
    const { adapter, candidate } = await oneCandidate(deps)

    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'skipped',
      idempotent: false,
      reason: 'EMAIL_ATTACHMENT_READINESS_IDENTITY_MISMATCH',
    })
    expect(deps.trigger.dispatch).not.toHaveBeenCalled()
  })

  it('returns a content-safe cause when trigger dispatch throws', async () => {
    const deps = dependencies()
    vi.mocked(deps.trigger.dispatch).mockRejectedValue(
      new Error('provider payload body text api_key=private-secret-value')
    )
    const { adapter, candidate } = await oneCandidate(deps)

    await expect(adapter.dispatch(candidate)).resolves.toEqual({
      status: 'failed',
      idempotent: false,
      reason: 'SOURCE_SYSTEM_FAILURE',
    })
  })

  it('maps policy denial to skip but treats source and policy identity failures as cursor-blocking', async () => {
    const denied = dependencies()
    vi.mocked(denied.trigger.dispatch).mockResolvedValueOnce({
      status: 'skipped',
      reason: 'policy_denied',
    })
    const deniedCandidate = await oneCandidate(denied)
    await expect(deniedCandidate.adapter.dispatch(deniedCandidate.candidate)).resolves.toEqual({
      status: 'skipped', idempotent: false, reason: 'SOURCE_POLICY_BLOCKED',
    })

    const missing = dependencies()
    vi.mocked(missing.trigger.dispatch).mockResolvedValueOnce({
      status: 'skipped',
      reason: 'source_missing',
    })
    const missingCandidate = await oneCandidate(missing)
    await expect(missingCandidate.adapter.dispatch(missingCandidate.candidate)).resolves.toEqual({
      status: 'skipped',
      idempotent: false,
      reason: 'EMAIL_ATTACHMENT_ADMISSION_SOURCE_MISSING',
    })

    const inactive = dependencies()
    vi.mocked(inactive.trigger.dispatch).mockResolvedValueOnce({
      status: 'skipped',
      reason: 'adapter_inactive',
    })
    const inactiveCandidate = await oneCandidate(inactive)
    await expect(inactiveCandidate.adapter.dispatch(inactiveCandidate.candidate)).resolves.toEqual({
      status: 'skipped',
      idempotent: false,
      reason: 'EMAIL_ATTACHMENT_ADMISSION_ADAPTER_INACTIVE',
    })

    const mismatchedPolicy = dependencies()
    vi.mocked(mismatchedPolicy.trigger.dispatch).mockResolvedValueOnce({
      status: 'queued',
      preparedJobId: JOB,
      requirementId: REQUIREMENT,
      policyRevision: POLICY_REVISION,
      policyHash: HASH_A,
      idempotent: true,
    })
    const policyCandidate = await oneCandidate(mismatchedPolicy)
    await expect(policyCandidate.adapter.dispatch(policyCandidate.candidate)).resolves.toEqual({
      status: 'failed',
      idempotent: false,
      reason: 'EMAIL_ATTACHMENT_ADMISSION_POLICY_CHANGED',
    })
  })
})
