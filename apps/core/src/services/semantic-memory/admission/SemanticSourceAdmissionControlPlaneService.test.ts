import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS } from '../../../settings/semantic-memory/contracts'

import {
  deriveSemanticSourceRuleKey,
  deriveSemanticSourceSelectorHash,
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionOverrides,
  type SemanticSourceAdmissionRule,
  type SemanticSourceAdmissionSelector,
} from './SemanticSourceAdmissionContracts'
import {
  SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA,
  SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_PLAN,
  SEMANTIC_SOURCE_ADMISSION_CONTROL_MAX_WINDOW_MS,
  SEMANTIC_SOURCE_ADMISSION_CONTROL_START_SKEW_MS,
  SemanticSourceAdmissionControlPlaneError,
  SemanticSourceAdmissionControlPlaneService,
  type SemanticSourceAdmissionControlPlaneRulePort,
} from './SemanticSourceAdmissionControlPlaneService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ACTOR_ID = '22222222-2222-4222-8222-222222222222'
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID_TWO = '66666666-6666-4666-8666-666666666666'
const CONTAINER_ID = '44444444-4444-4444-8444-444444444444'
const OPERATION_ID = '55555555-5555-4555-8555-555555555555'
const REQUEST_ID = 'request-source-admission-1'
const START_AT = '2026-08-15T06:00:00.000Z'
const END_AT = '2026-08-15T08:00:00.000Z'

function admitRequest(overrides: Record<string, unknown> = {}) {
  return {
    action: 'admit',
    expected_revision: 0,
    source_family: 'email_message',
    source_account_id: ACCOUNT_ID,
    external_container_id: CONTAINER_ID,
    direction: 'inbound',
    history_start_at: START_AT,
    history_end_at: END_AT,
    include_thread_context: false,
    reason: 'source_admission_rule_create_or_replace',
    ...overrides,
  }
}

function authority(request: unknown, overrides: Record<string, unknown> = {}) {
  return {
    tenantId: TENANT_ID,
    actorId: ACTOR_ID,
    operationId: OPERATION_ID,
    requestId: REQUEST_ID,
    request,
    ...overrides,
  }
}

function canarySelector(
  overrides: Partial<SemanticSourceAdmissionSelector> = {}
): SemanticSourceAdmissionSelector {
  return normalizeSemanticSourceSelector({
    sourceFamily: 'email_message',
    sourceObjectRefId: null,
    sourceAccountId: ACCOUNT_ID,
    externalContainerId: CONTAINER_ID,
    partyRole: 'any',
    partyMatchType: null,
    partyMatchValue: null,
    direction: 'inbound',
    ...overrides,
  })
}

function canaryOverrides(
  overrides: Partial<SemanticSourceAdmissionOverrides> = {}
): SemanticSourceAdmissionOverrides {
  return normalizeSemanticSourceAdmissionOverrides({
    enabled: true,
    admissionAction: 'include',
    processingPolicy: 'remote_allowed',
    historyStartAt: START_AT,
    historyEndAt: END_AT,
    includeThreadContext: false,
    includeAttachments: false,
    attachmentMimeAllowlist: null,
    maxAttachmentBytes: null,
    priority: 0,
    ...overrides,
  })
}

function rule(
  input: {
    selector?: SemanticSourceAdmissionSelector
    overrides?: SemanticSourceAdmissionOverrides
    revision?: number
    isCurrent?: boolean
    operationId?: string
  } = {}
): SemanticSourceAdmissionRule {
  const selector = input.selector ?? canarySelector()
  const overrides = input.overrides ?? canaryOverrides()
  return {
    schema: 'sara.semantic-source-admission-rule.v1',
    id: randomUUID(),
    tenantId: TENANT_ID,
    workspaceKey: '00000000-0000-0000-0000-000000000000',
    scopeKind: 'tenant',
    ownerUserId: null,
    ruleKey: deriveSemanticSourceRuleKey(selector),
    revision: input.revision ?? 1,
    isCurrent: input.isCurrent ?? true,
    selector,
    overrides,
    selectorHash: deriveSemanticSourceSelectorHash({ selector, overrides }),
    supersedesRuleId: null,
    operationId: input.operationId ?? randomUUID(),
    createdBy: ACTOR_ID,
    createdAt: new Date('2026-08-15T06:01:00.000Z'),
    retiredAt: null,
  }
}

function createPort(): SemanticSourceAdmissionControlPlaneRulePort {
  return {
    readCurrent: vi.fn(async () => null),
    readCurrentForTenant: vi.fn(async () => []),
    readByOperation: vi.fn(async () => null),
    persistAuditedRevision: vi.fn(async (_authority, requestInput) => {
      const request = requestInput as {
        operationId: string
        expectedRevision: number
        selector: SemanticSourceAdmissionSelector
        overrides: SemanticSourceAdmissionOverrides
      }
      return {
        exactRetry: false,
        rule: rule({
          selector: request.selector,
          overrides: request.overrides,
          revision: request.expectedRevision + 1,
          operationId: request.operationId,
        }),
      }
    }),
  }
}

function createSingletonGuardPort(): SemanticSourceAdmissionControlPlaneRulePort {
  const currentByRuleKey = new Map<string, SemanticSourceAdmissionRule>()
  const byOperation = new Map<string, SemanticSourceAdmissionRule>()
  return {
    readCurrent: vi.fn(async (input) => currentByRuleKey.get(input.ruleKey) ?? null),
    readCurrentForTenant: vi.fn(async () => [...currentByRuleKey.values()]),
    readByOperation: vi.fn(async (input) => byOperation.get(input.operationId) ?? null),
    persistAuditedRevision: vi.fn(async (_authorityInput, requestInput, auditInput) => {
      const request = requestInput as {
        operationId: string
        expectedRevision: number
        selector: SemanticSourceAdmissionSelector
        overrides: SemanticSourceAdmissionOverrides
      }
      const audit = auditInput as { enforceSingleActiveEmailCanary?: boolean }
      if (audit.enforceSingleActiveEmailCanary !== true) {
        throw Object.assign(new Error(), { code: 'SOURCE_ADMISSION_MUTATION_INVALID' })
      }
      const ruleKey = deriveSemanticSourceRuleKey(request.selector)
      if (
        request.overrides.enabled &&
        [...currentByRuleKey.values()].some(
          (candidate) => candidate.overrides.enabled && candidate.ruleKey !== ruleKey
        )
      ) {
        throw Object.assign(new Error(), { code: 'SOURCE_ADMISSION_ACTIVE_SCOPE_CONFLICT' })
      }
      const current = currentByRuleKey.get(ruleKey)
      if ((current?.revision ?? 0) !== request.expectedRevision) {
        throw Object.assign(new Error(), { code: 'SOURCE_ADMISSION_STALE_REVISION' })
      }
      const next = rule({
        selector: request.selector,
        overrides: request.overrides,
        revision: request.expectedRevision + 1,
        operationId: request.operationId,
      })
      currentByRuleKey.set(ruleKey, next)
      byOperation.set(request.operationId, next)
      return { rule: next, exactRetry: false }
    }),
  }
}

describe('SemanticSourceAdmissionControlPlaneService', () => {
  let port: SemanticSourceAdmissionControlPlaneRulePort
  let service: SemanticSourceAdmissionControlPlaneService

  beforeEach(() => {
    port = createPort()
    service = new SemanticSourceAdmissionControlPlaneService(port, () => Date.parse(START_AT))
  })

  it('reports saved attachment/local-only policy and refuses a legacy remote canary override', async () => {
    const configured = structuredClone(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    configured.email.enabled = true
    configured.email.includeAttachments = true
    configured.email.defaultProcessingPolicy = 'local_only'
    const settingsService = new SemanticSourceAdmissionControlPlaneService(
      port, () => Date.parse(START_AT), async () => configured
    )
    await expect(settingsService.readCurrent({ tenantId: TENANT_ID })).resolves.toMatchObject({
      plan: { include_attachments: true, processing_policy: 'local_only' },
    })
    await expect(settingsService.mutate(authority(admitRequest()))).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID',
    })
    expect(port.persistAuditedRevision).not.toHaveBeenCalled()
  })

  it('derives the one narrow Email canary selector and fixed safe overrides server-side', async () => {
    const result = await service.mutate(authority(admitRequest()))

    expect(port.persistAuditedRevision).toHaveBeenCalledTimes(1)
    const [persistedAuthority, persistedRequest, audit] = vi.mocked(port.persistAuditedRevision)
      .mock.calls[0]
    expect(persistedAuthority).toEqual({ tenantId: TENANT_ID, createdBy: ACTOR_ID })
    expect(persistedRequest).toEqual({
      operationId: OPERATION_ID,
      expectedRevision: 0,
      selector: {
        sourceFamily: 'email_message',
        sourceObjectRefId: null,
        sourceAccountId: ACCOUNT_ID,
        externalContainerId: CONTAINER_ID,
        partyRole: 'any',
        partyMatchType: null,
        partyMatchValueNorm: null,
        direction: 'inbound',
      },
      overrides: {
        enabled: true,
        admissionAction: 'include',
        processingPolicy: 'remote_allowed',
        historyStartAt: START_AT,
        historyEndAt: END_AT,
        includeThreadContext: false,
        includeAttachments: false,
        attachmentMimeAllowlist: null,
        maxAttachmentBytes: null,
        priority: 0,
      },
    })
    expect(audit).toEqual({
      reason: 'source_admission_rule_create_or_replace',
      requestId: REQUEST_ID,
      enforceSingleActiveEmailCanary: true,
    })
    expect(result).toMatchObject({
      schema: SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA,
      action: 'admit',
      exact_retry: false,
      rule: {
        source_family: 'email_message',
        revision: 1,
        is_current: true,
        enabled: true,
      },
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(ACCOUNT_ID)
    expect(serialized).not.toContain(CONTAINER_ID)
    expect(serialized).not.toContain(START_AT)
  })

  it('accepts an omitted container only as an exact server-derived null scope', async () => {
    await service.mutate(
      authority(admitRequest({ source_family: 'email_thread', external_container_id: undefined }))
    )

    const [, persistedRequest] = vi.mocked(port.persistAuditedRevision).mock.calls[0]
    expect(persistedRequest).toMatchObject({
      selector: {
        sourceFamily: 'email_thread',
        sourceAccountId: ACCOUNT_ID,
        externalContainerId: null,
        sourceObjectRefId: null,
        partyRole: 'any',
      },
    })
  })

  it('accepts public offset datetimes and sends canonical UTC instants to the audited owner', async () => {
    await expect(
      service.mutate(
        authority(
          admitRequest({
            history_start_at: '2026-08-15T08:00:00.000+02:00',
            history_end_at: '2026-08-15T10:00:00.000+02:00',
          })
        )
      )
    ).resolves.toMatchObject({ action: 'admit', rule: { revision: 1, enabled: true } })

    const [, persistedRequest] = vi.mocked(port.persistAuditedRevision).mock.calls[0]
    expect(persistedRequest).toMatchObject({
      overrides: {
        historyStartAt: START_AT,
        historyEndAt: END_AT,
      },
    })
  })

  it.each([
    ['non-Email family', { source_family: 'email_attachment' }],
    ['missing account', { source_account_id: undefined }],
    ['nil account', { source_account_id: '00000000-0000-0000-0000-000000000000' }],
    ['implicit direction', { direction: 'any' }],
    ['missing thread context', { include_thread_context: undefined }],
    ['free-form reason', { reason: 'please include this mailbox' }],
    ['unbounded history end', { history_end_at: undefined }],
    ['reversed history window', { history_start_at: END_AT, history_end_at: START_AT }],
    ['object selector injection', { source_object_ref_id: randomUUID() }],
    ['party selector injection', { party_role: 'sender' }],
    ['attachment policy injection', { include_attachments: true }],
  ])('rejects %s before any read or write', async (_name, invalid) => {
    await expect(service.mutate(authority(admitRequest(invalid)))).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID',
    })
    expect(port.readCurrent).not.toHaveBeenCalled()
    expect(port.persistAuditedRevision).not.toHaveBeenCalled()
  })

  it.each([
    [
      'historical start outside bounded skew',
      {
        history_start_at: new Date(
          Date.parse(START_AT) - SEMANTIC_SOURCE_ADMISSION_CONTROL_START_SKEW_MS - 1
        ).toISOString(),
      },
    ],
    ['zero-duration window', { history_end_at: START_AT }],
    [
      'window above the 24-hour maximum',
      {
        history_end_at: new Date(
          Date.parse(START_AT) + SEMANTIC_SOURCE_ADMISSION_CONTROL_MAX_WINDOW_MS + 1
        ).toISOString(),
      },
    ],
  ])('rejects %s without calling the audited owner', async (_name, invalid) => {
    await expect(service.mutate(authority(admitRequest(invalid)))).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID',
    })
    expect(port.readCurrent).not.toHaveBeenCalled()
    expect(port.persistAuditedRevision).not.toHaveBeenCalled()
  })

  it('rejects an entirely elapsed window even when its start remains inside bounded skew', async () => {
    const now = Date.parse(START_AT)
    await expect(
      service.mutate(
        authority(
          admitRequest({
            history_start_at: new Date(now - 4 * 60 * 1_000).toISOString(),
            history_end_at: new Date(now - 3 * 60 * 1_000).toISOString(),
          })
        )
      )
    ).rejects.toMatchObject({ code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID' })
    expect(port.readByOperation).toHaveBeenCalledTimes(1)
    expect(port.persistAuditedRevision).not.toHaveBeenCalled()
  })

  it('permits a delayed exact admit retry while preserving canonical owner comparison', async () => {
    const existing = rule({ revision: 1, operationId: OPERATION_ID })
    vi.mocked(port.readByOperation).mockResolvedValue(existing)
    vi.mocked(port.persistAuditedRevision).mockResolvedValue({
      rule: existing,
      exactRetry: true,
    })
    const delayedService = new SemanticSourceAdmissionControlPlaneService(
      port,
      () => Date.parse(START_AT) + SEMANTIC_SOURCE_ADMISSION_CONTROL_START_SKEW_MS + 1
    )

    await expect(delayedService.mutate(authority(admitRequest()))).resolves.toMatchObject({
      action: 'admit',
      exact_retry: true,
      rule: { revision: 1, enabled: true },
    })
    expect(port.readByOperation).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      operationId: OPERATION_ID,
    })
    expect(port.persistAuditedRevision).toHaveBeenCalledTimes(1)
  })

  it('permits an exact retry after the originally bounded window has elapsed', async () => {
    const existing = rule({ revision: 1, operationId: OPERATION_ID })
    vi.mocked(port.readByOperation).mockResolvedValue(existing)
    vi.mocked(port.persistAuditedRevision).mockResolvedValue({
      rule: existing,
      exactRetry: true,
    })
    const elapsedService = new SemanticSourceAdmissionControlPlaneService(
      port,
      () => Date.parse(END_AT) + 1
    )

    await expect(elapsedService.mutate(authority(admitRequest()))).resolves.toMatchObject({
      action: 'admit',
      exact_retry: true,
      rule: { revision: 1, enabled: true },
    })
    expect(port.readByOperation).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      operationId: OPERATION_ID,
    })
    expect(port.persistAuditedRevision).toHaveBeenCalledTimes(1)
  })

  it('rejects a new delayed admit before persistence', async () => {
    const delayedService = new SemanticSourceAdmissionControlPlaneService(
      port,
      () => Date.parse(START_AT) + SEMANTIC_SOURCE_ADMISSION_CONTROL_START_SKEW_MS + 1
    )

    await expect(delayedService.mutate(authority(admitRequest()))).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID',
    })
    expect(port.readByOperation).toHaveBeenCalledTimes(1)
    expect(port.persistAuditedRevision).not.toHaveBeenCalled()
  })

  it('delegates a delayed reused-operation mismatch to the canonical idempotency authority', async () => {
    vi.mocked(port.readByOperation).mockResolvedValue(rule({ operationId: OPERATION_ID }))
    vi.mocked(port.persistAuditedRevision).mockRejectedValue(
      Object.assign(new Error(), { code: 'SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT' })
    )
    const delayedService = new SemanticSourceAdmissionControlPlaneService(
      port,
      () => Date.parse(START_AT) + SEMANTIC_SOURCE_ADMISSION_CONTROL_START_SKEW_MS + 1
    )

    await expect(
      delayedService.mutate(
        authority(admitRequest({ source_family: 'email_thread', include_thread_context: true }))
      )
    ).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_IDEMPOTENCY_CONFLICT',
    })
    expect(port.persistAuditedRevision).toHaveBeenCalledTimes(1)
  })

  it('requires non-nil server-owned tenant, actor and operation identities', async () => {
    await expect(
      service.mutate(authority(admitRequest(), { actorId: 'caller-supplied-actor' }))
    ).rejects.toBeInstanceOf(SemanticSourceAdmissionControlPlaneError)
    await expect(
      service.mutate(authority(admitRequest(), { tenantId: NIL_UUID_FOR_TEST }))
    ).rejects.toMatchObject({ code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID' })
    expect(port.persistAuditedRevision).not.toHaveBeenCalled()
  })

  it('retires the exact current narrow rule by appending a disabled revision without widening it', async () => {
    const current = rule({ revision: 4 })
    vi.mocked(port.readCurrent).mockResolvedValue(current)
    vi.mocked(port.persistAuditedRevision).mockResolvedValue({
      exactRetry: false,
      rule: rule({
        selector: current.selector,
        overrides: { ...current.overrides, enabled: false },
        revision: 5,
        operationId: OPERATION_ID,
      }),
    })

    const result = await service.mutate(
      authority({
        action: 'retire',
        rule_key: current.ruleKey,
        expected_revision: 4,
        reason: 'source_admission_rule_retire',
      })
    )

    expect(port.readCurrent).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      ruleKey: current.ruleKey,
    })
    const [, request, audit] = vi.mocked(port.persistAuditedRevision).mock.calls[0]
    expect(request).toEqual({
      operationId: OPERATION_ID,
      expectedRevision: 4,
      selector: current.selector,
      overrides: { ...current.overrides, enabled: false },
    })
    expect(audit).toEqual({
      reason: 'source_admission_rule_retire',
      requestId: REQUEST_ID,
      enforceSingleActiveEmailCanary: true,
    })
    expect(result).toMatchObject({
      action: 'retire',
      rule: { revision: 5, is_current: true, enabled: false },
    })
  })

  it('allows an exact retirement retry while refusing a second logical retirement', async () => {
    const disabled = rule({
      overrides: canaryOverrides({ enabled: false }),
      revision: 5,
      operationId: OPERATION_ID,
    })
    vi.mocked(port.readCurrent).mockResolvedValue(disabled)
    vi.mocked(port.persistAuditedRevision).mockResolvedValue({ rule: disabled, exactRetry: true })

    await expect(
      service.mutate(
        authority({
          action: 'retire',
          rule_key: disabled.ruleKey,
          expected_revision: 4,
          reason: 'source_admission_rule_retire',
        })
      )
    ).resolves.toMatchObject({ action: 'retire', exact_retry: true })

    await expect(
      service.mutate(
        authority(
          {
            action: 'retire',
            rule_key: disabled.ruleKey,
            expected_revision: 5,
            reason: 'source_admission_rule_retire',
          },
          { operationId: randomUUID() }
        )
      )
    ).rejects.toMatchObject({ code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_RETIRABLE' })
  })

  it('rejects missing, stale, cross-family and widened rules before retirement persistence', async () => {
    const current = rule({ revision: 2 })
    vi.mocked(port.readCurrent)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(current)
      .mockResolvedValueOnce(
        rule({ selector: canarySelector({ sourceFamily: 'email_attachment' }) })
      )
      .mockResolvedValueOnce(rule({ overrides: canaryOverrides({ includeAttachments: true }) }))
    const request = (ruleKey: string, expectedRevision = 2) =>
      authority({
        action: 'retire',
        rule_key: ruleKey,
        expected_revision: expectedRevision,
        reason: 'source_admission_rule_retire',
      })

    await expect(requestMutation(service, request(current.ruleKey))).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_FOUND',
    })
    await expect(requestMutation(service, request(current.ruleKey, 1))).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_STALE_REVISION',
    })
    await expect(requestMutation(service, request(current.ruleKey))).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_RETIRABLE',
    })
    await expect(requestMutation(service, request(current.ruleKey))).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_RETIRABLE',
    })
    expect(port.persistAuditedRevision).not.toHaveBeenCalled()
  })

  it('returns only current narrow Email metadata without selector or source content', async () => {
    const visible = rule({ revision: 2 })
    const retired = rule({ isCurrent: false })
    const crossFamily = rule({ selector: canarySelector({ sourceFamily: 'chat' }) })
    const widened = rule({
      overrides: canaryOverrides({ attachmentMimeAllowlist: ['text/plain'] }),
    })
    vi.mocked(port.readCurrentForTenant).mockResolvedValue([widened, crossFamily, retired, visible])

    const result = await service.readCurrent({ tenantId: TENANT_ID })

    expect(result).toEqual({
      schema: SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA,
      plan: SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_PLAN,
      rules: [
        {
          source_family: 'email_message',
          rule_id: visible.id,
          rule_key: visible.ruleKey,
          operation_id: visible.operationId,
          selector_hash: visible.selectorHash,
          revision: 2,
          is_current: true,
          enabled: true,
        },
      ],
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(ACCOUNT_ID)
    expect(serialized).not.toContain(CONTAINER_ID)
    expect(serialized).not.toContain(START_AT)
    expect(serialized).not.toContain('"selector"')
    expect(serialized).not.toContain('source_admission_rule_')
    expect(Object.isFrozen(result.plan)).toBe(true)
    expect(Object.isFrozen(result.plan.source_families)).toBe(true)
    expect(result.plan.future_end_required).toBe(true)
  })

  it('keeps one active tenant Email canary while allowing same-rule revision and retire-then-replace', async () => {
    port = createSingletonGuardPort()
    service = new SemanticSourceAdmissionControlPlaneService(port, () => Date.parse(START_AT))

    const first = await service.mutate(authority(admitRequest()))
    await expect(
      service.mutate(
        authority(
          admitRequest({
            source_family: 'email_thread',
            source_account_id: ACCOUNT_ID_TWO,
            external_container_id: undefined,
            direction: 'outbound',
            include_thread_context: true,
          }),
          { operationId: randomUUID() }
        )
      )
    ).rejects.toMatchObject({
      code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_ACTIVE_SCOPE_CONFLICT',
    })

    const revised = await service.mutate(
      authority(admitRequest({ expected_revision: 1 }), { operationId: randomUUID() })
    )
    expect(revised.rule).toMatchObject({
      rule_key: first.rule.rule_key,
      revision: 2,
      enabled: true,
    })

    await expect(
      service.mutate(
        authority(
          {
            action: 'retire',
            rule_key: revised.rule.rule_key,
            expected_revision: 2,
            reason: 'source_admission_rule_retire',
          },
          { operationId: randomUUID() }
        )
      )
    ).resolves.toMatchObject({ action: 'retire', rule: { revision: 3, enabled: false } })

    await expect(
      service.mutate(
        authority(
          admitRequest({
            source_family: 'email_thread',
            source_account_id: ACCOUNT_ID_TWO,
            external_container_id: undefined,
            direction: 'outbound',
            include_thread_context: true,
          }),
          { operationId: randomUUID() }
        )
      )
    ).resolves.toMatchObject({
      action: 'admit',
      rule: { source_family: 'email_thread', revision: 1, enabled: true },
    })
    expect(port.persistAuditedRevision).toHaveBeenCalledTimes(5)
  })

  it.each([
    ['SOURCE_ADMISSION_STALE_REVISION', 'SEMANTIC_SOURCE_ADMISSION_CONTROL_STALE_REVISION'],
    [
      'SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT',
      'SEMANTIC_SOURCE_ADMISSION_CONTROL_IDEMPOTENCY_CONFLICT',
    ],
    [
      'SOURCE_ADMISSION_ACTIVE_SCOPE_CONFLICT',
      'SEMANTIC_SOURCE_ADMISSION_CONTROL_ACTIVE_SCOPE_CONFLICT',
    ],
    ['SOURCE_ADMISSION_MUTATION_INVALID', 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID'],
    [
      'SOURCE_ADMISSION_TRANSACTION_RETRY_EXHAUSTED',
      'SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE',
    ],
  ])('maps owner error %s to stable control-plane code %s', async (ownerCode, expectedCode) => {
    vi.mocked(port.persistAuditedRevision).mockRejectedValue(
      Object.assign(new Error(), { code: ownerCode })
    )
    await expect(service.mutate(authority(admitRequest()))).rejects.toMatchObject({
      code: expectedCode,
    })
  })
})

const NIL_UUID_FOR_TEST = '00000000-0000-0000-0000-000000000000'

function requestMutation(
  service: SemanticSourceAdmissionControlPlaneService,
  input: Parameters<SemanticSourceAdmissionControlPlaneService['mutate']>[0]
) {
  return service.mutate(input)
}
