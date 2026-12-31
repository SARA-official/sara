import { randomUUID } from 'node:crypto'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const adapterStates = vi.hoisted(() => ({
  chat: 'existing_compatibility',
  email_message: 'existing_compatibility',
  email_thread: 'existing_compatibility',
  email_attachment: 'existing_compatibility',
}))

vi.mock('../registries/SemanticSourceAdapterRegistry', () => {
  const registrations = [
    {
      source_family: 'chat',
      canonical_object_type: 'chat_message',
      state: adapterStates.chat,
    },
    {
      source_family: 'email_message',
      canonical_object_type: 'email_message',
      state: adapterStates.email_message,
    },
    {
      source_family: 'email_thread',
      canonical_object_type: 'email_thread',
      state: adapterStates.email_thread,
    },
    {
      source_family: 'email_attachment',
      canonical_object_type: 'email_attachment',
      state: adapterStates.email_attachment,
    },
  ] as const
  return {
    listSemanticSourceAdapterRegistrations: () => registrations,
    getSemanticSourceAdapterRegistration: (family: keyof typeof adapterStates) => {
      const registration = registrations.find((candidate) => candidate.source_family === family)
      return registration ? { ...registration, state: adapterStates[family] } : null
    },
  }
})

import {
  SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA,
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
  deriveSemanticSourceRuleKey,
  deriveSemanticSourceSelectorHash,
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionOverrides,
  type SemanticSourceAdmissionRule,
  type SemanticSourceAdmissionSelector,
  type SemanticSourceFamily,
} from './SemanticSourceAdmissionContracts'
import { deriveSemanticSourceAdmissionPolicyIdentity } from './SemanticSourceAdmissionPolicyIdentity'
import {
  objectReferenceDecisions,
  SemanticSourceAdmissionService,
  type SemanticSourceAdmissionChatSnapshot,
  type SemanticSourceAdmissionEmailSnapshot,
  type SemanticSourceAdmissionObjectSnapshot,
  type SemanticSourceAdmissionReadRepository,
} from './SemanticSourceAdmissionService'

const tenantId = randomUUID()
const otherTenantId = randomUUID()
const objectRefId = randomUUID()
const sourceObjectId = randomUUID()
const accountId = randomUUID()
const containerId = randomUUID()
const creatorId = randomUUID()

const object: SemanticSourceAdmissionObjectSnapshot = {
  objectRefId,
  objectType: 'chat_message',
  objectId: sourceObjectId,
  sourceVersion: '1',
  sourceHash: 'a'.repeat(64),
  visibilityScope: 'tenant',
  deleted: false,
  noAiUsage: false,
  ownerUserId: creatorId,
  aiContextEnabled: null,
  workCaptureOwnerId: null,
  sourceProvider: null,
  sourceAccountId: null,
}

const emailSnapshot: SemanticSourceAdmissionEmailSnapshot = {
  tenantId,
  sourceFamily: 'email_message',
  sourceObjectRefId: objectRefId,
  sourceAccountId: accountId,
  externalContainerIds: [containerId],
  direction: 'inbound',
  occurredAt: new Date('2026-08-02T09:00:00.000Z'),
  senderEmailNorms: ['person@example.com'],
  recipientEmailNorms: ['owner@workspace.test', 'colleague@example.net'],
  mailboxOwnedEmailNorms: ['owner@workspace.test'],
  sourceDeleted: false,
  sourceNoAiUsage: false,
  accountStatus: 'active',
  attachment: null,
}

function selector(
  values: Partial<SemanticSourceAdmissionSelector> = {}
): SemanticSourceAdmissionSelector {
  return normalizeSemanticSourceSelector({
    sourceFamily: values.sourceFamily ?? 'email_message',
    sourceObjectRefId: values.sourceObjectRefId ?? null,
    sourceAccountId: values.sourceAccountId ?? null,
    externalContainerId: values.externalContainerId ?? null,
    partyRole: values.partyRole ?? 'any',
    partyMatchType: values.partyMatchType ?? null,
    partyMatchValue: values.partyMatchValueNorm === undefined ? null : values.partyMatchValueNorm,
    direction: values.direction ?? 'any',
  })
}

function overrides(
  values: Partial<SemanticSourceAdmissionOverrides> = {}
): SemanticSourceAdmissionOverrides {
  return normalizeSemanticSourceAdmissionOverrides({
    enabled: true,
    admissionAction: 'include',
    processingPolicy: 'inherit',
    historyStartAt: null,
    historyEndAt: null,
    includeThreadContext: null,
    includeAttachments: null,
    attachmentMimeAllowlist: null,
    maxAttachmentBytes: null,
    priority: 0,
    ...values,
  })
}

function rule(
  input: {
    selector?: SemanticSourceAdmissionSelector
    overrides?: SemanticSourceAdmissionOverrides
    revision?: number
  } = {}
): SemanticSourceAdmissionRule {
  const ruleSelector = input.selector ?? selector({ sourceFamily: 'chat' })
  const ruleOverrides = input.overrides ?? overrides()
  return {
    schema: SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA,
    id: randomUUID(),
    tenantId,
    workspaceKey: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
    scopeKind: 'tenant',
    ownerUserId: null,
    ruleKey: deriveSemanticSourceRuleKey(ruleSelector),
    revision: input.revision ?? 1,
    isCurrent: true,
    selector: ruleSelector,
    overrides: ruleOverrides,
    selectorHash: deriveSemanticSourceSelectorHash({
      selector: ruleSelector,
      overrides: ruleOverrides,
    }),
    supersedesRuleId: null,
    operationId: randomUUID(),
    createdBy: creatorId,
    createdAt: new Date('2026-08-02T10:00:00.000Z'),
    retiredAt: null,
  }
}

function objectFor(
  family: SemanticSourceFamily,
  values: Partial<SemanticSourceAdmissionObjectSnapshot> = {}
): SemanticSourceAdmissionObjectSnapshot {
  const objectType = family === 'chat' ? 'chat_message' : family
  return { ...object, objectType, ...values }
}

function snapshotFor(
  family: Exclude<SemanticSourceFamily, 'chat'>,
  values: Partial<SemanticSourceAdmissionEmailSnapshot> = {}
): SemanticSourceAdmissionEmailSnapshot {
  return { ...emailSnapshot, sourceFamily: family, ...values }
}

function service(input: {
  object?: SemanticSourceAdmissionObjectSnapshot
  rules?: readonly SemanticSourceAdmissionRule[]
  chat?: Partial<SemanticSourceAdmissionChatSnapshot> | null
  admitsProactiveWakeQuotes?: SemanticSourceAdmissionReadRepository['admitsProactiveWakeQuotes']
  threadOwner?: string
  email?: SemanticSourceAdmissionEmailSnapshot
  missingEmailAllowed?: boolean
}, options?: ConstructorParameters<typeof SemanticSourceAdmissionService>[1]) {
  const repository: SemanticSourceAdmissionReadRepository = {
    readObject: async () => input.object ?? object,
    readCurrentRules: async () => input.rules ?? [],
    readChatSource: async () => input.chat === null ? undefined : ({
      role: input.chat?.role ?? 'user',
      aiContextEnabled: input.chat?.aiContextEnabled ?? true,
      occurredAt: new Date('2026-08-02T09:00:00.000Z'),
      ownerUserId: input.chat?.ownerUserId ?? creatorId,
      deleted: input.chat?.deleted ?? false,
    }),
    admitsProactiveWakeQuotes: input.admitsProactiveWakeQuotes,
    readChatThreadOwner: async () => input.threadOwner,
    readEmailSource: async () => input.email,
    allowsMissingEmailSource: async () => input.missingEmailAllowed ?? false,
  }
  return new SemanticSourceAdmissionService(repository, options)
}

async function readEmail(input: {
  family?: Exclude<SemanticSourceFamily, 'chat'>
  rules?: readonly SemanticSourceAdmissionRule[]
  email?: SemanticSourceAdmissionEmailSnapshot
  object?: Partial<SemanticSourceAdmissionObjectSnapshot>
}) {
  const family = input.family ?? 'email_message'
  return service({
    object: objectFor(family, input.object),
    rules: input.rules,
    email: input.email ?? snapshotFor(family),
  }).read({ tenantId, objectRefId })
}

beforeEach(() => {
  adapterStates.chat = 'existing_compatibility'
  adapterStates.email_message = 'existing_compatibility'
  adapterStates.email_thread = 'existing_compatibility'
  adapterStates.email_attachment = 'existing_compatibility'
})

describe('SemanticSourceAdmissionService', () => {
  it('uses the authorized object projection for the same development decisions and skips native sources', async () => {
    const row = { id: objectRefId, object_type: 'dev_ledger_event', object_id: sourceObjectId,
      source_version: 1, source_hash: object.sourceHash.toUpperCase(), visibility_scope: 'tenant', deleted_at: null,
      no_ai_usage: false, owner_user_id: creatorId, ai_context_enabled: null, work_capture_owner_id: null,
      source_provider: null, source_account_id: null }
    for (const noAiUsage of [false, true]) {
      const expected = await service({ object: { ...object, objectType: row.object_type, noAiUsage } })
        .read({ tenantId, objectRefId, userId: creatorId })
      expect(objectReferenceDecisions([{ ...row, no_ai_usage: noAiUsage }]).get(row.id)).toEqual(expected)
    }
    for (const type of ['chat_message', 'chat_thread', 'chat_run', 'email_message', 'email_thread', 'email_attachment']) {
      expect(objectReferenceDecisions([{ ...row, object_type: type }]).size).toBe(0)
    }
  })

  it('preserves the accepted explicit-user Chat policy when no new rule exists', async () => {
    await expect(service({}).read({ tenantId, objectRefId })).resolves.toMatchObject({
      admitted: true,
      sourceState: 'available',
      origin: null,
      applicable: true,
      reason: 'legacy_chat_policy',
      sourceFamily: 'chat',
    })
  })

  it('keeps disabled Chat rules inert under the legacy fallback', async () => {
    const disabled = rule({
      selector: selector({ sourceFamily: 'chat' }),
      overrides: overrides({ enabled: false, admissionAction: 'exclude' }),
    })
    await expect(
      service({ rules: [disabled] }).read({ tenantId, objectRefId })
    ).resolves.toMatchObject({ admitted: true, reason: 'legacy_chat_policy' })
  })

  it('keeps current Chat rules and privacy hard blocks unchanged', async () => {
    const exclusion = rule({
      selector: selector({ sourceFamily: 'chat' }),
      overrides: overrides({ admissionAction: 'exclude' }),
    })
    await expect(
      service({ rules: [exclusion] }).read({ tenantId, objectRefId })
    ).resolves.toMatchObject({
      admitted: false,
      reason: 'effective_rule',
      decision: { ruleId: exclusion.id, action: 'exclude' },
    })
    await expect(
      service({ object: { ...object, noAiUsage: true }, rules: [rule()] }).read({
        tenantId,
        objectRefId,
      })
    ).resolves.toMatchObject({
      admitted: false,
      reason: 'hard_block',
      decision: { hardBlock: 'no_ai_usage' },
    })
  })

  it('checks each receipt against current disclosure even when two facts share a wake', async () => {
    const input = { tenantId, objectRefId, userId: creatorId }
    const admitsProactiveWakeQuotes = vi.fn(async ({ quotes }: { quotes: readonly string[] }) =>
      quotes.every(quote => quote === 'visible span'))
    const wake = { chat: { role: 'system' as const }, admitsProactiveWakeQuotes }
    const reader = service(wake)
    await expect(reader.read(input)).resolves.toMatchObject({ admitted: false })
    expect(admitsProactiveWakeQuotes).not.toHaveBeenCalled()
    await expect(reader.read(input, ['visible span'])).resolves.toMatchObject({
      admitted: true, sourceState: 'available', policyRevision: 'chat-proactive-wake-quote-read.v1',
    })
    expect(admitsProactiveWakeQuotes).toHaveBeenCalledWith({
      tenantId, userId: creatorId, messageId: sourceObjectId, quotes: ['visible span'],
    })
    await expect(reader.read(input, ['visible span', 'withdrawn span'])).resolves.toMatchObject({
      admitted: false, sourceState: 'blocked',
    })
    const exclusion = rule({
      selector: selector({ sourceFamily: 'chat' }),
      overrides: overrides({ admissionAction: 'exclude' }),
    })
    await expect(service({ ...wake, rules: [exclusion] }).read(input, ['visible span']))
      .resolves.toMatchObject({ admitted: false, reason: 'effective_rule' })
  })

  it('rechecks the version and every span after a wake changes or its disclosure is revoked', async () => {
    const input = { tenantId, userId: creatorId, objectRefId,
      wakeSource: { sourceVersion: object.sourceVersion, sourceHash: object.sourceHash } }
    let text: string | undefined = 'first span and second span'
    const admitsProactiveWakeQuotes = vi.fn(async ({ quotes }: { quotes: readonly string[] }) =>
      quotes.every(quote => text?.includes(quote)))
    const reader = service({ chat: { role: 'system' }, admitsProactiveWakeQuotes })
    const spans = ['first span', 'second span']
    await expect(reader.read(input, spans)).resolves.toMatchObject({ admitted: true })
    for (const change of [{ sourceVersion: '2' }, { sourceHash: 'b'.repeat(64) }]) {
      await expect(reader.read({ ...input, wakeSource: { ...input.wakeSource, ...change } }, spans))
        .resolves.toMatchObject({ admitted: false })
    }
    expect(admitsProactiveWakeQuotes).toHaveBeenCalledTimes(1)
    text = 'first span and edited text'
    await expect(reader.read(input, ['first span'])).resolves.toMatchObject({ admitted: true })
    await expect(reader.read(input, spans)).resolves.toMatchObject({ admitted: false })
    text = undefined
    await expect(reader.read(input, ['first span'])).resolves.toMatchObject({ admitted: false })
  })

  it.each([
    { chat: { ownerUserId: randomUUID() } },
    { chat: { deleted: true } },
    { chat: { aiContextEnabled: false } },
    { object: { ...object, noAiUsage: true } },
    { object: { ...object, ownerUserId: randomUUID() } },
    { object: { ...object, aiContextEnabled: false } },
  ])('blocks inaccessible wake sources before disclosure (%o)', async values => {
    const admitsProactiveWakeQuotes = vi.fn(async () => true)
    const reader = service({
      ...values, chat: { ...values.chat, role: 'system' }, admitsProactiveWakeQuotes,
    })
    await expect(reader.read({ tenantId, objectRefId, userId: creatorId }, ['visible span']))
      .resolves.toMatchObject({ admitted: false, sourceState: 'blocked' })
    expect(admitsProactiveWakeQuotes).not.toHaveBeenCalled()
  })

  it('admits an enabled assistant source for canonical reading of an existing research fact', async () => {
    await expect(
      service({ chat: { role: 'assistant', aiContextEnabled: true } }).read({
        tenantId,
        objectRefId,
      })
    ).resolves.toMatchObject({
      admitted: true,
      reason: 'legacy_chat_policy',
      policyRevision: 'chat-assistant-source-read.v1',
    })
  })

  it.each([
    { role:'system' as const, aiContextEnabled:true },
    { role:'assistant' as const, aiContextEnabled:false },
    { role:'user' as const, aiContextEnabled:false },
  ])('keeps non-conversation and disabled sources blocked: %j', async chat => {
    await expect(service({chat}).read({tenantId,objectRefId})).resolves.toMatchObject({
      admitted: false,
      reason: 'hard_block',
      decision: { hardBlock: 'content_unavailable' },
    })
  })

  it.each([{deleted:true},{noAiUsage:true}])('keeps assistant research provenance behind object privacy fences: %j',async flags=>{
    await expect(service({object:{...object,...flags},chat:{role:'assistant',aiContextEnabled:true}})
      .read({tenantId,objectRefId})).resolves.toMatchObject({admitted:false,reason:'hard_block'})
  })

  it('still applies explicit exclusion rules to assistant research sources',async()=>{
    await expect(service({chat:{role:'assistant',aiContextEnabled:true},rules:[rule({overrides:overrides({admissionAction:'exclude'})})]})
      .read({tenantId,objectRefId})).resolves.toMatchObject({admitted:false,reason:'effective_rule'})
  })
  it('applies outbound Chat rules to assistant sources without treating them as owner statements',async()=>{
    const exclusion=rule({selector:selector({sourceFamily:'chat',direction:'outbound'}),overrides:overrides({admissionAction:'exclude'})})
    await expect(service({chat:{role:'assistant',aiContextEnabled:true},rules:[exclusion]})
      .read({tenantId,objectRefId})).resolves.toMatchObject({admitted:false,reason:'effective_rule',decision:{ruleId:exclusion.id}})
  })

  it('denies an executable email source when no enabled matching rule exists', async () => {
    const result = await readEmail({})
    const identity = deriveSemanticSourceAdmissionPolicyIdentity([])
    expect(result).toMatchObject({
      admitted: false,
      applicable: true,
      reason: 'effective_rule',
      sourceFamily: 'email_message',
      policyRevision: identity.revision,
      policyHash: identity.hash,
      decision: { reason: 'default_exclude', ruleId: null },
    })
  })

  it('requires an executable registered adapter before evaluating email policy', async () => {
    adapterStates.email_message = 'reserved_disabled'
    await expect(readEmail({})).resolves.toMatchObject({
      admitted: false,
      reason: 'adapter_inactive',
      decision: null,
    })
  })

  it.each([
    [
      'exact sender address',
      selector({
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'person@example.com',
      }),
    ],
    [
      'sender domain',
      selector({
        partyRole: 'sender',
        partyMatchType: 'domain',
        partyMatchValueNorm: 'example.com',
      }),
    ],
    [
      'external counterparty',
      selector({
        partyRole: 'counterparty',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'colleague@example.net',
      }),
    ],
    ['direction', selector({ direction: 'inbound' })],
    ['account', selector({ sourceAccountId: accountId })],
    ['container', selector({ externalContainerId: containerId })],
  ] as const)('matches canonical email %s selectors', async (_name, matchingSelector) => {
    const inclusion = rule({ selector: matchingSelector })
    await expect(readEmail({ rules: [inclusion] })).resolves.toMatchObject({
      admitted: true,
      decision: { ruleId: inclusion.id, reason: 'matching_rule' },
    })
  })

  it('matches an inclusive date window and rejects a non-matching window', async () => {
    const matching = rule({
      selector: selector(),
      overrides: overrides({
        historyStartAt: '2026-08-01T00:00:00.000Z',
        historyEndAt: '2026-08-03T00:00:00.000Z',
      }),
    })
    const future = rule({
      selector: selector(),
      overrides: overrides({ historyStartAt: '2026-08-03T00:00:00.000Z' }),
    })
    await expect(readEmail({ rules: [matching] })).resolves.toMatchObject({ admitted: true })
    await expect(readEmail({ rules: [future] })).resolves.toMatchObject({
      admitted: false,
      decision: { reason: 'default_exclude' },
    })
  })

  it('uses mailbox-owned identities only to remove owned parties from counterparty matching', async () => {
    const owned = rule({
      selector: selector({
        partyRole: 'counterparty',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'owner@workspace.test',
      }),
    })
    await expect(readEmail({ rules: [owned] })).resolves.toMatchObject({
      admitted: false,
      decision: { reason: 'default_exclude' },
    })
  })

  it('lets an exclusion win an equal-specificity and equal-priority tie', async () => {
    const matchingSelector = selector({ sourceAccountId: accountId })
    const inclusion = rule({ selector: matchingSelector })
    const exclusion = rule({
      selector: matchingSelector,
      overrides: overrides({ admissionAction: 'exclude' }),
    })
    await expect(readEmail({ rules: [inclusion, exclusion] })).resolves.toMatchObject({
      admitted: false,
      decision: { ruleId: exclusion.id, action: 'exclude' },
    })
  })

  it('keeps exact source-object precedence and exact policy identity', async () => {
    const exact = rule({
      selector: selector({
        sourceObjectRefId: objectRefId,
        sourceAccountId: accountId,
        externalContainerId: containerId,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'person@example.com',
      }),
    })
    const broadExclusion = rule({
      selector: selector({ sourceAccountId: accountId }),
      overrides: overrides({ admissionAction: 'exclude', priority: 100_000 }),
    })
    const identity = deriveSemanticSourceAdmissionPolicyIdentity([broadExclusion, exact])
    await expect(readEmail({ rules: [broadExclusion, exact] })).resolves.toMatchObject({
      admitted: true,
      policyRevision: identity.revision,
      policyHash: identity.hash,
      decision: { ruleId: exact.id, specificity: 14 },
    })
  })

  it('evaluates thread policy from the tenant-bound thread snapshot', async () => {
    const inclusion = rule({
      selector: selector({
        sourceFamily: 'email_thread',
        partyRole: 'recipient',
        partyMatchType: 'domain',
        partyMatchValueNorm: 'example.net',
      }),
    })
    await expect(
      readEmail({
        family: 'email_thread',
        email: snapshotFor('email_thread'),
        rules: [inclusion],
      })
    ).resolves.toMatchObject({ admitted: true, decision: { ruleId: inclusion.id } })
  })

  it('applies attachment policy to parent-message account, container, party, direction and date selectors', async () => {
    const attachment = snapshotFor('email_attachment', {
      attachment: {
        parentMessageId: randomUUID(),
        parentMessageObjectRefId: randomUUID(),
        mimeType: 'application/pdf',
        sizeBytes: 1024,
      },
    })
    const inclusion = rule({
      selector: selector({
        sourceFamily: 'email_attachment',
        sourceAccountId: accountId,
        externalContainerId: containerId,
        partyRole: 'sender',
        partyMatchType: 'exact_email',
        partyMatchValueNorm: 'person@example.com',
        direction: 'inbound',
      }),
      overrides: overrides({
        historyStartAt: '2026-08-01T00:00:00.000Z',
        historyEndAt: '2026-08-03T00:00:00.000Z',
        includeAttachments: true,
        attachmentMimeAllowlist: ['application/pdf'],
        maxAttachmentBytes: 2048,
      }),
    })
    await expect(
      readEmail({ family: 'email_attachment', email: attachment, rules: [inclusion] })
    ).resolves.toMatchObject({ admitted: true, decision: { ruleId: inclusion.id } })
  })

  it.each([
    ['disabled attachments', { includeAttachments: false }],
    [
      'disallowed MIME',
      { includeAttachments: true, attachmentMimeAllowlist: ['text/plain'] as string[] },
    ],
    ['oversized attachment', { includeAttachments: true, maxAttachmentBytes: 512 }],
  ] as const)('denies attachment policy for %s', async (_name, policy) => {
    const attachment = snapshotFor('email_attachment', {
      attachment: {
        parentMessageId: randomUUID(),
        parentMessageObjectRefId: randomUUID(),
        mimeType: 'application/pdf',
        sizeBytes: 1024,
      },
    })
    const inclusion = rule({
      selector: selector({ sourceFamily: 'email_attachment' }),
      overrides: overrides(policy),
    })
    await expect(
      readEmail({ family: 'email_attachment', email: attachment, rules: [inclusion] })
    ).resolves.toMatchObject({
      admitted: false,
      reason: 'effective_rule',
      decision: { admitted: false, ruleId: inclusion.id },
    })
  })

  it.each([
    ['deleted object', { object: { deleted: true } }],
    ['object no_ai_usage', { object: { noAiUsage: true } }],
    ['deleted source', { email: snapshotFor('email_message', { sourceDeleted: true }) }],
    ['source no_ai_usage', { email: snapshotFor('email_message', { sourceNoAiUsage: true }) }],
    ['revoked account', { email: snapshotFor('email_message', { accountStatus: 'revoked' }) }],
  ] as const)('hard-blocks %s before an inclusion', async (_name, values) => {
    const inclusion = rule({ selector: selector() })
    await expect(readEmail({ ...values, rules: [inclusion] })).resolves.toMatchObject({
      admitted: false,
      reason: 'hard_block',
    })
  })

  it('fails closed when an injected email snapshot crosses the tenant boundary', async () => {
    const inclusion = rule({ selector: selector() })
    await expect(
      readEmail({
        email: snapshotFor('email_message', { tenantId: otherTenantId }),
        rules: [inclusion],
      })
    ).resolves.toMatchObject({
      admitted: false,
      reason: 'hard_block',
      decision: { hardBlock: 'content_unavailable', ruleId: null },
    })
  })

  it('preserves object policy for unregistered object types', async () => {
    await expect(
      service({ object: { ...object, objectType: 'calendar_event' } }).read({
        tenantId,
        objectRefId,
      })
    ).resolves.toMatchObject({
      admitted: true,
      applicable: false,
      reason: 'object_policy_only',
    })
  })

  it('keeps strict Chat admission denied and returns only origin for a deleted enabled message', async () => {
    const result = await service({ chat: { deleted: true } }).read({
      tenantId, objectRefId, userId: creatorId,
    })
    expect(result).toMatchObject({
      admitted: false, sourceState: 'no_longer_available', reason: 'hard_block',
      decision: { hardBlock: 'content_unavailable' },
      origin: { occurredAt: new Date('2026-08-02T09:00:00.000Z'), sender: `user:${creatorId}` },
    })
  })

  it.each([
    ['AI disabled on the deleted message', { chat: { deleted: true, aiContextEnabled: false } }],
    ['non-conversation message', { chat: { deleted: true, role: 'system' as const } }],
    ['different native thread owner', { chat: { deleted: true, ownerUserId: randomUUID() } }],
    ['AI disabled before hard deletion', { chat: null, object: { ...object, aiContextEnabled: false } }],
    ['unowned hard-deleted message', { chat: null, object: { ...object, ownerUserId: null } }],
    ['deleted private capture', { object: { ...object, deleted: true, workCaptureOwnerId: creatorId } }],
    ['NoAI on a deleted object', { object: { ...object, deleted: true, noAiUsage: true } }],
    ['current Chat exclusion', { chat: { deleted: true }, rules: [rule({ overrides: overrides({ admissionAction: 'exclude' }) })] }],
  ] as const)('keeps %s blocked even after deletion', async (_name, input) => {
    const result = await service(input).read({ tenantId, objectRefId, userId: creatorId })
    expect(result).toMatchObject({ admitted: false, sourceState: 'blocked', origin: null })
  })

  it('admits unavailable provenance for a hard-deleted Chat message or thread only to its owner', async () => {
    for (const objectType of ['chat_message', 'chat_thread']) {
      const admission = service({ chat: null, object: { ...object, objectType } })
      await expect(admission.read({ tenantId, objectRefId, userId: creatorId })).resolves.toMatchObject({
        admitted: false,
        sourceState: 'no_longer_available',
        origin: { occurredAt: null, sender: `user:${creatorId}` },
      })
      await expect(admission.read({ tenantId, objectRefId, userId: randomUUID() })).resolves.toMatchObject({
        admitted: false, sourceState: 'blocked', origin: null,
      })
    }
  })

  it('returns deleted email provenance only when the current mail rule would admit the live source', async () => {
    const snapshot = snapshotFor('email_message', { sourceDeleted: true, excludedFromLiveCorrespondence: true })
    const include = rule({ selector: selector() })
    const includeAfterDeletion = rule({
      selector: selector(), overrides: overrides({ historyStartAt: '2026-08-03T00:00:00.000Z' }),
    })
    await expect(readEmail({ email: snapshot, rules: [include] })).resolves.toMatchObject({
      admitted: false,
      sourceState: 'no_longer_available',
      origin: { occurredAt: emailSnapshot.occurredAt, sender: 'person@example.com' },
    })
    await expect(readEmail({ email: snapshot, rules: [includeAfterDeletion] })).resolves.toMatchObject({
      admitted: false, sourceState: 'blocked', origin: null,
    })
    for (const policy of [
      { accountStatus: 'revoked' as const }, { sourceNoAiUsage: true }, { contentUnavailable: true },
    ]) {
      await expect(readEmail({ email: { ...snapshot, ...policy }, rules: [include] })).resolves.toMatchObject({
        admitted: false, sourceState: 'blocked', origin: null,
      })
    }
  })

  it('replays a missing mail against current rules using only retained date and sender and a readable mailbox', async () => {
    const senderSelector = selector({
      sourceAccountId: accountId, partyRole: 'sender', partyMatchType: 'exact_email',
      partyMatchValueNorm: 'person@example.com',
    })
    const include = rule({
      selector: senderSelector, overrides: overrides({ historyStartAt: '2026-08-01T00:00:00.000Z' }),
    })
    const object = objectFor('email_message', { sourceAccountId: accountId })
    const input = {
      tenantId, objectRefId, userId: creatorId,
      policySnapshot: { mail: { mail_date: '2026-08-02T09:00:00.000Z', sender_email: 'person@example.com' } },
    }
    const admission = service({ object, rules: [include], missingEmailAllowed: true })
    await expect(admission.read(input)).resolves.toMatchObject({
      admitted: false, sourceState: 'no_longer_available', nativeSourceMissing: true,
      origin: { occurredAt: emailSnapshot.occurredAt, sender: 'person@example.com' },
    })
    await expect(admission.read({ ...input, policySnapshot: { mail: { sender_email: 'person@example.com' } } }))
      .resolves.toMatchObject({ admitted: false, sourceState: 'blocked', origin: null })
    await expect(admission.read({ ...input, userId: randomUUID() }))
      .resolves.toMatchObject({ admitted: false, sourceState: 'blocked', origin: null })
    await expect(service({ object, rules: [include], missingEmailAllowed: false }).read(input))
      .resolves.toMatchObject({ admitted: false, sourceState: 'blocked', origin: null })
    const exclusion = rule({
      selector: selector({ ...senderSelector, direction: 'inbound' }),
      overrides: overrides({ admissionAction: 'exclude' }),
    })
    await expect(service({ object, rules: [include, exclusion], missingEmailAllowed: true }).read(input))
      .resolves.toMatchObject({ admitted: false, sourceState: 'blocked', origin: null })
  })
})

describe('owner form source admission', () => {
  const formObject = { ...object, objectType: 'owner_form_input', visibilityScope: 'scope' }
  function formReader(capture?: {sourceVersion: string; sourceHash: string}, noAiUsage = false) {
    return new SemanticSourceAdmissionService({
      readObject: async () => ({ ...formObject, noAiUsage }),
      readChatSource: async () => undefined,
      readEmailSource: async () => undefined,
      readCurrentRules: async () => [],
      readOwnerFormSource: async () => capture,
    })
  }
  it('requires an authenticated fresh form capture instead of object-ref-only admission', async () => {
    const result = await formReader().read({ tenantId, objectRefId })
    expect(result).toMatchObject({ admitted: false, applicable: true, reason: 'hard_block' })
  })
  it('admits the exact current owner form identity and refuses a changed hash or revision', async () => {
    expect(await formReader({ sourceVersion: '1', sourceHash: object.sourceHash }).read({ tenantId, objectRefId }))
      .toMatchObject({ admitted: true, reason: 'owner_form_policy', policyRevision: 'owner-form-input.v1' })
    expect(await formReader({ sourceVersion: '2', sourceHash: object.sourceHash }).read({ tenantId, objectRefId }))
      .toMatchObject({ admitted: false })
    expect(await formReader({ sourceVersion: '1', sourceHash: 'b'.repeat(64) }).read({ tenantId, objectRefId }))
      .toMatchObject({ admitted: false })
  })
  it('retains the existing NoAI hard block for a valid owner form capture', async () => {
    expect(await formReader({ sourceVersion: '1', sourceHash: object.sourceHash }, true).read({ tenantId, objectRefId }))
      .toMatchObject({ admitted: false, reason: 'hard_block' })
  })
})

it('checks distinct program proofs for the same run and never gives the proof to another actor', async () => {
  const check = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
  const reader = new SemanticSourceAdmissionService({
    readObject: async () => ({ ...object, objectType: 'chat_run' }),
    readCurrentRules: async () => [], readChatProgramLineage: check,
    readChatSource: async () => undefined, readEmailSource: async () => undefined,
  })
  const read = (userId: string, version: number) => reader.read({ tenantId, objectRefId, userId,
    policySnapshot: { chat_program: { version } } })
  expect((await read(creatorId, 1))?.admitted).toBe(true)
  expect((await read(creatorId, 2))?.admitted).toBe(false)
  expect((await read(randomUUID(), 1))?.admitted).toBe(false)
  expect(check.mock.calls.map(([request]) => request.lineage)).toEqual([{ version: 1 }, { version: 2 }])
})

describe('S74 admission SQL by source family', () => {
  it.each(['owner_form_input', 'email_thread', 'missing_mail', 'chat_message', 'chat_run'])(
    'keeps the number of page queries constant for %s across missing sources', async family => {
      const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = await import('kysely')
      const { runWithDatabaseTenantContext } = await import('../../DatabaseTenantContext')
      const { createKyselySemanticSourceAdmissionReadRepository } = await import('./KyselySemanticSourceAdmissionReadRepository')
      const { withRegisteredReadSnapshot } = await import('../../atomic-units/snapshotReadOnce')
      const counts: number[] = []
      for (const size of [1, 40, 101]) {
        const driver = new DummyDriver()
        const thread_id = randomUUID(), session_id = randomUUID()
        const refs = Array.from({ length: size }, () => ({
          id: randomUUID(), object_id: randomUUID(), object_type: family, owner_user_id: creatorId,
          creator_user_id: creatorId, source_hash: object.sourceHash, source_version: 1,
          lineage: { thread_id, session_id, steps: [{ reply_id: randomUUID(), step_id: randomUUID() }] },
        }))
        const queries: string[] = []
        const unrelated = { ...refs[0]!, id: randomUUID(), object_id: randomUUID() }
        const population = family === 'chat_message' ? [...refs, unrelated] : refs
        const wakeQueries: (readonly unknown[])[] = []
        driver.acquireConnection = async () => ({ executeQuery: async ({ sql, parameters }: {
          sql: string; parameters: readonly unknown[]
        }) => {
          queries.push(sql)
          if (sql.includes('from "chat_threads" as "thread"')) wakeQueries.push(parameters)
          if (sql.includes('from "object_ref"') && !sql.includes('as "ref"')) return { rows: population }
          if (sql.includes('from "chat_messages"')) return { rows: population.map(row => ({ id: row.object_id })) }
          return { rows: [] }
        } }) as never
        const db = new Kysely<import('../../../config/database').Database>({ dialect: {
          createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
          createIntrospector: client => new PostgresIntrospector(client), createQueryCompiler: () => new PostgresQueryCompiler(),
        } })
        try {
          await runWithDatabaseTenantContext({ tenantId, userId: creatorId }, () => db.transaction().execute(async trx => {
            const repository = createKyselySemanticSourceAdmissionReadRepository(trx, {
              tenantId, objectRefIds: population.map(row => row.id), programLineage: refs.map(row => row.lineage),
              wakeMessageIds: refs.map(row => row.object_id),
            })
            for (const row of refs) {
              const input = { tenantId, userId: creatorId, objectRefId: row.id, objectId: row.object_id }
              const value = family === 'owner_form_input' ? await repository.readOwnerFormSource!(input)
                : family === 'email_thread' ? await repository.readEmailSource({ ...input, sourceFamily: 'email_thread' })
                : family === 'missing_mail' ? await repository.allowsMissingEmailSource!({ ...input, sourceFamily: 'email_message' })
                : family === 'chat_message' ? await repository.admitsProactiveWakeQuotes!({ ...input, messageId: row.object_id, quotes: ['TEST'] })
                : await repository.readChatProgramLineage!({ ...input, runId: row.object_id, lineage: row.lineage })
              expect(value).toBeFalsy()
            }
            if (family === 'chat_message') {
              expect(wakeQueries).toHaveLength(1)
              const read = async (rows: typeof refs) => {
                const page = createKyselySemanticSourceAdmissionReadRepository(trx, {
                  tenantId, objectRefIds: rows.map(row => row.id), wakeMessageIds: rows.map(row => row.object_id),
                })
                return page.admitsProactiveWakeQuotes!({ tenantId, userId: creatorId,
                  messageId: rows[0]!.object_id, quotes: ['another span'] })
              }
              await withRegisteredReadSnapshot(trx, async () => {
                expect(await read(refs)).toBe(false)
                expect(await read([refs[0]!])).toBe(false)
                expect(wakeQueries).toHaveLength(2)
                expect(await read([refs[0]!, unrelated])).toBe(false)
                expect(wakeQueries[2]).toContain(unrelated.object_id)
                expect(wakeQueries[2]).not.toContain(refs[0]!.object_id)
              })
              await withRegisteredReadSnapshot(trx, () => read([refs[0]!]))
              expect(wakeQueries[3]).toContain(refs[0]!.object_id)
            }
          }))
          if (family === 'chat_message') {
            expect(wakeQueries).toHaveLength(4)
            expect(wakeQueries[0]).toEqual(expect.arrayContaining(refs.map(row => row.object_id)))
            expect(wakeQueries[0]).not.toContain(unrelated.object_id)
          }
          counts.push(queries.length)
        } finally { await db.destroy() }
      }
      expect(counts[0]).toBeGreaterThan(0)
      expect(new Set(counts).size).toBe(1)
    })

  describe('reading finished knowledge without the dates of the rules', () => {
    // Every source here is from 2 August.
    const dates = { historyStartAt: '2026-10-01T00:00:00.000Z' }
    const reading = { ignoreHistoryWindow: true }
    const mailRule = (values: Partial<SemanticSourceAdmissionOverrides> = {}, family: SemanticSourceFamily = 'email_message') =>
      rule({ selector: selector({ sourceFamily: family }), overrides: overrides({ ...dates, ...values }) })

    it('admits an older mail for reading only, under the same policy identity', async () => {
      const input = { object: objectFor('email_message'), rules: [mailRule()], email: snapshotFor('email_message') }
      const processed = await service(input).read({ tenantId, objectRefId })
      const read = await service(input, reading).read({ tenantId, objectRefId })
      expect(processed).toMatchObject({ admitted: false, sourceState: 'blocked' })
      expect(read).toMatchObject({ admitted: true, sourceState: 'available' })
      // Nothing that watches the policy for changes can see a difference.
      expect([read!.policyRevision, read!.policyHash]).toEqual([processed!.policyRevision, processed!.policyHash])
    })

    it('never classifies an older mail, whatever the options say', async () => {
      const input = { rules: [mailRule()], email: snapshotFor('email_message') }
      for (const options of [undefined, reading]) {
        await expect(service(input, options).admitsUnregisteredEmailMessage({ tenantId, messageId: sourceObjectId })).resolves.toBe(false)
      }
    })

    it('keeps the attachment limits of the rule', async () => {
      const attachment = { parentMessageId: randomUUID(), parentMessageObjectRefId: null, mimeType: 'application/pdf', sizeBytes: 100 }
      const read = async (values: Partial<SemanticSourceAdmissionOverrides>) => (await service({
        object: objectFor('email_attachment'), rules: [mailRule(values, 'email_attachment')],
        email: snapshotFor('email_attachment', { attachment }),
      }, reading).read({ tenantId, objectRefId }))!.admitted
      expect(await read({ includeAttachments: true })).toBe(true)
      expect(await read({ includeAttachments: false })).toBe(false)
      expect(await read({ includeAttachments: true, attachmentMimeAllowlist: ['text/plain'] })).toBe(false)
      expect(await read({ includeAttachments: true, maxAttachmentBytes: 99 })).toBe(false)
    })

    it('treats an older source that is gone like a newer one', async () => {
      const gone = { object: objectFor('email_message', { deleted: true }), email: snapshotFor('email_message', { sourceDeleted: true }) }
      const state = async (values: Partial<SemanticSourceAdmissionOverrides>, options?: typeof reading) =>
        (await service({ ...gone, rules: [mailRule(values)] }, options).read({ tenantId, objectRefId }))!
      expect(await state({ historyStartAt: null })).toMatchObject({ admitted: false, sourceState: 'no_longer_available' })
      expect(await state({}, reading)).toMatchObject({ admitted: false, sourceState: 'no_longer_available' })
      expect(await state({})).toMatchObject({ admitted: false, sourceState: 'blocked' })
      expect(await state({ admissionAction: 'exclude', historyStartAt: null }, reading)).toMatchObject({ admitted: false, sourceState: 'blocked' })
    })

    it('needs no date of a vanished source for an including rule, but does for an exclusion', async () => {
      const vanished = { object: objectFor('email_message', { sourceAccountId: accountId, aiContextEnabled: true }), missingEmailAllowed: true }
      const state = async (rules: SemanticSourceAdmissionRule[], options?: typeof reading) =>
        (await service({ ...vanished, rules }, options).read({ tenantId, objectRefId, userId: creatorId }))!.sourceState
      const exclusion = rule({ selector: selector({ sourceAccountId: accountId }), overrides: overrides({ ...dates, admissionAction: 'exclude' }) })
      expect(await state([mailRule()], reading)).toBe('no_longer_available')
      expect(await state([mailRule()])).toBe('blocked')
      expect(await state([mailRule(), exclusion], reading)).toBe('blocked')
      const chat = async (options?: typeof reading) => (await service({ object: objectFor('chat', { aiContextEnabled: true }), chat: null,
        rules: [mailRule({}, 'chat')] }, options).read({ tenantId, objectRefId, userId: creatorId }))!.sourceState
      expect([await chat(), await chat(reading)]).toEqual(['blocked', 'no_longer_available'])
    })
  })
})
