import { OWNER_FORM_OBJECT_TYPE, OWNER_FORM_POLICY_REVISION } from '../../atomic-units/OwnerFormSourceAdapter'
import { createHash } from 'node:crypto'

import type { Kysely } from 'kysely'

import type { Database } from '../../../config/database'
import type {
  SemanticSourceAdmissionEmailFamily,
  SemanticSourceAdmissionEmailSnapshot,
  SemanticSourceAdmissionChatSnapshot,
  SemanticSourceAdmissionObjectSnapshot,
  SemanticSourceAdmissionReadInput,
  SemanticSourceAdmissionReadOptions,
  SemanticSourceAdmissionReadRepository,
  SemanticSourceAdmissionReadResult,
} from './SemanticSourceAdmissionReadContracts'
import { admissionObjectSnapshot, createKyselySemanticSourceAdmissionReadRepository, type AdmissionObjectRow } from './KyselySemanticSourceAdmissionReadRepository'
import {
  CHAT_SOURCE_ADMISSION_POLICY_HASH,
  CHAT_SOURCE_ADMISSION_POLICY_REVISION,
} from '../../atomic-units/AtomicUnitSourceAdmissionCheckpointContract'
import {
  getSemanticSourceAdapterRegistration,
  listSemanticSourceAdapterRegistrations,
} from '../registries/SemanticSourceAdapterRegistry'
import type { SemanticSourceAdmissionRule } from './SemanticSourceAdmissionContracts'
import {
  evaluateSemanticSourceAdmission,
  type SemanticSourceAdmissionCandidate,
  type SemanticSourceAdmissionDecision,
  type SemanticSourceAdmissionHardBlock,
} from './SemanticSourceAdmissionEvaluator'
import { deriveSemanticSourceAdmissionPolicyIdentity } from './SemanticSourceAdmissionPolicyIdentity'

export * from './SemanticSourceAdmissionReadContracts'

const OBJECT_REF_POLICY_REVISION = 'object-ref-policy.v1'
const OBJECT_REF_POLICY_HASH = policyHash(OBJECT_REF_POLICY_REVISION)
const INACTIVE_ADAPTER_POLICY_REVISION = 'adapter-inactive.v1'
const INACTIVE_ADAPTER_POLICY_HASH = policyHash(INACTIVE_ADAPTER_POLICY_REVISION)
// Reading an existing research fact is distinct from discovering explicit-user assertions.
const WAKE_QUOTE_POLICY_REVISION = 'chat-proactive-wake-quote-read.v1'
const WAKE_QUOTE_POLICY_HASH = policyHash(WAKE_QUOTE_POLICY_REVISION)
const ASSISTANT_CHAT_READ_POLICY_REVISION = 'chat-assistant-source-read.v1'
const ASSISTANT_CHAT_READ_POLICY_HASH = policyHash(ASSISTANT_CHAT_READ_POLICY_REVISION)

/**
 * Read-only effective-policy boundary for already-registered semantic sources.
 *
 * This service never registers a source, schedules work or retrieves source content. Reserved
 * adapters remain fail-closed. Object types outside the semantic adapter registry retain the
 * existing object-ref privacy fence until their canonical adapter is introduced.
 */
export class SemanticSourceAdmissionService {
  constructor(
    private readonly repository: SemanticSourceAdmissionReadRepository,
    private readonly options: SemanticSourceAdmissionReadOptions = {}
  ) {}

  async read(
    input: SemanticSourceAdmissionReadInput,
    storedWakeQuotes?: readonly string[]
  ): Promise<SemanticSourceAdmissionReadResult | undefined> {
    const object = await this.repository.readObject(input)
    if (!object) return undefined

    if (object.objectType === OWNER_FORM_OBJECT_TYPE) {
      const capture = await this.repository.readOwnerFormSource?.(input)
      const admitted = objectHardBlock(object) === null && capture !== undefined &&
        capture.sourceVersion === object.sourceVersion && capture.sourceHash === object.sourceHash
      return { admitted, sourceState: admitted ? 'available' : 'blocked', origin: null,
        applicable: true, reason: admitted ? 'owner_form_policy' : 'hard_block',
        object, sourceFamily: null, policyRevision: OWNER_FORM_POLICY_REVISION,
        policyHash: policyHash(OWNER_FORM_POLICY_REVISION), decision: null }
    }

    const registration = listSemanticSourceAdapterRegistrations().find(
      (candidate) => candidate.canonical_object_type === object.objectType
    )
    if (!registration) {
      const readThread = object.objectType === 'chat_thread' && input.userId && this.repository.readChatThreadOwner
      const threadOwner = readThread
        ? await readThread({ tenantId: input.tenantId, threadId: object.objectId })
        : undefined
      const missingThread = Boolean(readThread && !threadOwner)
      const program = object.objectType === 'chat_run' ? input.policySnapshot?.chat_program : undefined
      const programUnavailable = program !== undefined && (!input.userId || object.ownerUserId !== input.userId ||
        !await this.repository.readChatProgramLineage?.({
          tenantId: input.tenantId, userId: input.userId, runId: object.objectId, lineage: program,
        }))
      return objectReferenceDecision(object, input.userId, missingThread, programUnavailable, threadOwner, Boolean(readThread))
    }

    const registered = getSemanticSourceAdapterRegistration(registration.source_family)
    if (!registered || registered.state === 'reserved_disabled') {
      return {
        admitted: false,
        sourceState: 'blocked',
        origin: null,
        applicable: true,
        reason: 'adapter_inactive',
        object,
        sourceFamily: registration.source_family,
        policyRevision: INACTIVE_ADAPTER_POLICY_REVISION,
        policyHash: INACTIVE_ADAPTER_POLICY_HASH,
        decision: null,
      }
    }

    const rules = (await this.repository.readCurrentRules({ tenantId: input.tenantId })).filter(
      (rule) => rule.selector.sourceFamily === registration.source_family
    )
    if (registration.source_family !== 'chat') {
      return this.readEmail({
        ...input,
        object,
        sourceFamily: registration.source_family,
        rules,
      })
    }

    const chat = await this.repository.readChatSource({
      tenantId: input.tenantId,
      messageId: object.objectId,
    })
    const hardBlocks = objectHardBlocks(object)
    const liveChat = chat?.deleted ? undefined : chat
    const verifiedWake = liveChat?.role === 'system' && liveChat.aiContextEnabled &&
      !hardBlocks.length && object.aiContextEnabled !== false && input.userId &&
      liveChat.ownerUserId === input.userId && object.ownerUserId === input.userId &&
      (!input.wakeSource || (input.wakeSource.sourceVersion === object.sourceVersion &&
        input.wakeSource.sourceHash === object.sourceHash)) &&
      storedWakeQuotes?.length && await this.repository.admitsProactiveWakeQuotes?.({
        tenantId: input.tenantId, userId: input.userId, messageId: object.objectId, quotes: storedWakeQuotes,
      })
    const canReadChat = chat && (chat.role === 'user' || chat.role === 'assistant' || verifiedWake) && chat.aiContextEnabled
    if (!liveChat || !canReadChat) {
      hardBlocks.push('content_unavailable')
    }
    const policyRevision = verifiedWake ? WAKE_QUOTE_POLICY_REVISION
      : liveChat?.role === 'assistant' ? ASSISTANT_CHAT_READ_POLICY_REVISION : CHAT_SOURCE_ADMISSION_POLICY_REVISION
    const policyHashValue = verifiedWake ? WAKE_QUOTE_POLICY_HASH
      : liveChat?.role === 'assistant' ? ASSISTANT_CHAT_READ_POLICY_HASH : CHAT_SOURCE_ADMISSION_POLICY_HASH
    const candidate: SemanticSourceAdmissionCandidate = {
      sourceFamily: 'chat',
      sourceObjectRefId: object.objectRefId,
      sourceAccountId: null,
      externalContainerIds: [],
      direction: liveChat?.role === 'assistant' ? 'outbound' : 'inbound',
      occurredAt: liveChat?.occurredAt ?? new Date(0),
      parties: [],
      hardBlocks,
    }
    const { ignoreHistoryWindow } = this.options
    const decision = evaluateSemanticSourceAdmission({ candidate, rules, ignoreHistoryWindow })
    const hasCurrentRules = rules.some((rule) => rule.isCurrent && rule.overrides.enabled)
    const chatOwnerUserId = chat
      ? chat.ownerUserId ?? null
      : object.ownerUserId ?? null
    if (decision.reason === 'hard_block') {
      const unavailable = (object.deleted || !liveChat) &&
        otherwiseReadable(object) && input.userId != null && chatOwnerUserId === input.userId &&
        (chat ? canReadChat : missingSourceAiEnabled(object, input.userId)) &&
        (!hasCurrentRules || replayChatRules(candidate, chat, rules, ignoreHistoryWindow))
      return {
        admitted: false,
        sourceState: unavailable ? 'no_longer_available' : 'blocked',
        origin: unavailable ? chatOrigin(chatOwnerUserId, chat?.occurredAt ?? null) : null,
        chatOwnerUserId,
        applicable: true,
        reason: 'hard_block',
        object,
        sourceFamily: 'chat',
        policyRevision,
        policyHash: policyHashValue,
        decision,
      }
    }
    if (!hasCurrentRules) {
      return {
        admitted: true,
        sourceState: 'available',
        origin: null,
        chatOwnerUserId,
        applicable: true,
        reason: 'legacy_chat_policy',
        object,
        sourceFamily: 'chat',
        policyRevision,
        policyHash: policyHashValue,
        decision: null,
      }
    }
    const identity = deriveSemanticSourceAdmissionPolicyIdentity(rules)
    return {
      admitted: decision.admitted,
      sourceState: decision.admitted ? 'available' : 'blocked',
      origin: null,
      chatOwnerUserId,
      applicable: true,
      reason: 'effective_rule',
      object,
      sourceFamily: 'chat',
      policyRevision: identity.revision,
      policyHash: identity.hash,
      decision,
    }
  }

  /** Identity of the tenant's mail-message rules, the same value `read` reports for a registered mail. */
  async readEmailMessagePolicyIdentity(input: { tenantId: string }) {
    const rules = await this.repository.readCurrentRules(input)
    return deriveSemanticSourceAdmissionPolicyIdentity(
      rules.filter((rule) => rule.selector.sourceFamily === 'email_message'))
  }

  /** Classification may precede object registration, including mail the gate did not keep.
   * This is processing: the dates of the rules apply here whatever the options say. */
  async admitsUnregisteredEmailMessage(input: { tenantId: string; messageId: string }): Promise<boolean> {
    const registration = getSemanticSourceAdapterRegistration('email_message')
    if (!registration || registration.state === 'reserved_disabled') return false
    const snapshot = await this.repository.readEmailSource({
      tenantId: input.tenantId, objectId: input.messageId,
      // The repository keys its native source read by this value. The rule candidate below has no object ref.
      objectRefId: input.messageId, sourceFamily: 'email_message',
    })
    if (!snapshot || snapshot.tenantId !== input.tenantId || snapshot.sourceFamily !== 'email_message' ||
        snapshot.excludedFromLiveCorrespondence) return false
    const rules = await this.repository.readCurrentRules({ tenantId: input.tenantId })
    const hardBlocks = emailHardBlocks(snapshot)
    if (snapshot.sourceDeleted) hardBlocks.push('source_deleted')
    return emailDecision({ sourceFamily: 'email_message', sourceObjectRefId: null, rules }, snapshot, hardBlocks).admitted
  }

  private async readEmail(input: SemanticSourceAdmissionReadInput & {
    object: SemanticSourceAdmissionObjectSnapshot
    sourceFamily: SemanticSourceAdmissionEmailFamily
    rules: readonly SemanticSourceAdmissionRule[]
  }): Promise<SemanticSourceAdmissionReadResult> {
    const native = await this.repository.readEmailSource({
      tenantId: input.tenantId,
      objectRefId: input.object.objectRefId,
      objectId: input.object.objectId,
      sourceFamily: input.sourceFamily,
    })
    const snapshot = native?.tenantId === input.tenantId &&
      native.sourceFamily === input.sourceFamily &&
      native.sourceObjectRefId === input.object.objectRefId ? native : undefined
    const liveSnapshot = snapshot?.excludedFromLiveCorrespondence ? undefined : snapshot
    const { ignoreHistoryWindow } = this.options
    const shownTo = ignoreHistoryWindow ? input.userId : null
    const hardBlocks = objectHardBlocks(input.object)
    hardBlocks.push(...emailHardBlocks(liveSnapshot, shownTo))
    if (liveSnapshot?.sourceDeleted) hardBlocks.push('source_deleted')
    const policy = { sourceFamily: input.sourceFamily, sourceObjectRefId: input.object.objectRefId, rules: input.rules, ignoreHistoryWindow }
    const effectiveDecision = emailDecision(policy, liveSnapshot, hardBlocks)
    let unavailable = false
    let nativeSourceMissing = false
    let origin: SemanticSourceAdmissionReadResult['origin'] = null
    if (!effectiveDecision.admitted && otherwiseReadable(input.object)) {
      if (snapshot && (input.object.deleted || snapshot.sourceDeleted) &&
        input.object.aiContextEnabled !== false &&
        emailDecision(policy, snapshot, emailHardBlocks(snapshot, shownTo)).admitted) {
        unavailable = true
        origin = emailOrigin(snapshot)
      } else if (!native && input.userId && input.sourceFamily !== 'email_attachment' &&
        input.object.ownerUserId === input.userId && input.object.sourceAccountId &&
        missingSourceAiEnabled(input.object, input.userId)) {
        const replay = replayMissingEmail({ ...input, ignoreHistoryWindow })
        if (replay && await this.repository.allowsMissingEmailSource?.({
          tenantId: input.tenantId,
          userId: input.userId,
          objectRefId: input.object.objectRefId,
          sourceFamily: input.sourceFamily,
        })) {
          unavailable = true
          nativeSourceMissing = true
          origin = replay
        }
      }
    }
    const identity = deriveSemanticSourceAdmissionPolicyIdentity(input.rules)
    return {
      admitted: effectiveDecision.admitted,
      sourceState: effectiveDecision.admitted ? 'available' : unavailable ? 'no_longer_available' : 'blocked',
      origin,
      nativeSourceMissing,
      applicable: true,
      reason: effectiveDecision.reason === 'hard_block' ? 'hard_block' : 'effective_rule',
      object: input.object,
      sourceFamily: input.sourceFamily,
      policyRevision: identity.revision,
      policyHash: identity.hash,
      decision: effectiveDecision,
    }
  }
}

function objectReferenceDecision(
  object: SemanticSourceAdmissionObjectSnapshot, userId?: string | null, missingThread = false,
  programUnavailable = false, threadOwner?: string, canReadThread = false,
): SemanticSourceAdmissionReadResult {
  const hardBlock = objectHardBlock(object) ?? (missingThread || programUnavailable ? 'content_unavailable' : null)
  const chatOwnerUserId = object.objectType === 'chat_thread'
    ? threadOwner ?? object.ownerUserId ?? null
    : null
  const unavailable = (object.deleted || missingThread) && otherwiseReadable(object) &&
    (object.objectType === 'chat_thread'
      ? canReadThread && userId != null && chatOwnerUserId === userId &&
        (!missingThread || missingSourceAiEnabled(object, userId))
      : object.aiContextEnabled !== false)
  return {
    admitted: hardBlock === null,
    sourceState: hardBlock === null ? 'available' : unavailable ? 'no_longer_available' : 'blocked',
    origin: unavailable ? chatOrigin(chatOwnerUserId, null) : null,
    chatOwnerUserId,
    applicable: false,
    reason: hardBlock === null ? 'object_policy_only' : 'hard_block',
    object,
    sourceFamily: null,
    policyRevision: OBJECT_REF_POLICY_REVISION,
    policyHash: OBJECT_REF_POLICY_HASH,
    decision: null,
  }
}

/** Resolve the same object-only policy in a single transaction batch. Anything
 * requiring a native adapter, form, thread or program goes through read(). */
export function objectReferenceDecisions(rows: readonly AdmissionObjectRow[]) {
  const policies = new Map<string, SemanticSourceAdmissionReadResult>()
  const native = new Set<string>(listSemanticSourceAdapterRegistrations().map(entry => entry.canonical_object_type))
  for (const row of rows) {
    if (native.has(row.object_type) || row.object_type === OWNER_FORM_OBJECT_TYPE
        || row.object_type === 'chat_thread' || row.object_type === 'chat_run') continue
    policies.set(row.id, objectReferenceDecision(admissionObjectSnapshot(row)))
  }
  return policies
}

export function createSemanticSourceAdmissionService(
  db: Kysely<Database>,
  options?: SemanticSourceAdmissionReadOptions,
  batch?: { tenantId: string; objectRefIds: readonly string[] },
): SemanticSourceAdmissionService {
  // One object already takes a single lookup. Only materialize a batch when there are siblings.
  const population = batch && batch.objectRefIds.length > 1 ? batch : undefined
  return new SemanticSourceAdmissionService(createKyselySemanticSourceAdmissionReadRepository(db, population), options)
}

/** A rule whose dates cannot be checked against a source that no longer tells its own date. */
function needsSourceDate(rule: SemanticSourceAdmissionRule, ignoreHistoryWindow?: boolean): boolean {
  return (rule.overrides.historyStartAt !== null || rule.overrides.historyEndAt !== null) &&
    !(ignoreHistoryWindow && rule.overrides.admissionAction === 'include')
}

function otherwiseReadable(object: SemanticSourceAdmissionObjectSnapshot): boolean {
  return ['tenant', 'scope'].includes(object.visibilityScope) && !object.noAiUsage &&
    !(object.deleted && object.workCaptureOwnerId)
}

function missingSourceAiEnabled(object: SemanticSourceAdmissionObjectSnapshot, userId: string): boolean {
  return object.aiContextEnabled === true ||
    (object.aiContextEnabled === null && object.ownerUserId === userId)
}

function chatOrigin(ownerUserId: string | null, occurredAt: Date | null) {
  return { occurredAt, sender: ownerUserId ? `user:${ownerUserId}` : null }
}

function replayChatRules(
  candidate: SemanticSourceAdmissionCandidate,
  chat: SemanticSourceAdmissionChatSnapshot | undefined,
  rules: readonly SemanticSourceAdmissionRule[],
  ignoreHistoryWindow?: boolean,
): boolean {
  if (chat) {
    return evaluateSemanticSourceAdmission({
      candidate: { ...candidate, hardBlocks: [], occurredAt: chat.occurredAt,
        direction: chat.role === 'assistant' ? 'outbound' : 'inbound' },
      rules,
      ignoreHistoryWindow,
    }).admitted
  }
  if (rules.some(rule => rule.isCurrent && rule.overrides.enabled && needsSourceDate(rule, ignoreHistoryWindow))) {
    return false
  }
  // With the message gone, its role is unknown. Both formerly readable roles must pass.
  return (['inbound', 'outbound'] as const).every(direction =>
    evaluateSemanticSourceAdmission({
      candidate: { ...candidate, direction, hardBlocks: [] },
      rules,
      ignoreHistoryWindow,
    }).admitted
  )
}

/**
 * `shownTo` is the person finished knowledge is shown to. Their own stored mail stays theirs in every
 * connection status, and its knowledge with it. Processing names nobody: a mailbox that is
 * not active stays closed there, and another person's does everywhere.
 */
function emailHardBlocks(snapshot: SemanticSourceAdmissionEmailSnapshot | undefined,
  shownTo?: string | null): SemanticSourceAdmissionHardBlock[] {
  if (!snapshot) return ['content_unavailable']
  const hardBlocks: SemanticSourceAdmissionHardBlock[] = []
  if (snapshot.sourceNoAiUsage) hardBlocks.push('no_ai_usage')
  const ownStoredMail = !!shownTo && snapshot.accountOwnerUserId === shownTo && snapshot.accountGone === false
  // A deleted account or removed mail closes the source for everyone, whatever status the row still has.
  if (snapshot.accountGone || snapshot.accountStatus !== 'active' && !ownStoredMail) hardBlocks.push('account_unavailable')
  if (snapshot.contentUnavailable || !snapshot.direction || !snapshot.occurredAt) {
    hardBlocks.push('content_unavailable')
  }
  return hardBlocks
}

function emailDecision(
  input: { sourceObjectRefId: string | null; sourceFamily: SemanticSourceAdmissionEmailFamily;
    rules: readonly SemanticSourceAdmissionRule[] } & SemanticSourceAdmissionReadOptions,
  snapshot: SemanticSourceAdmissionEmailSnapshot | undefined,
  hardBlocks: readonly SemanticSourceAdmissionHardBlock[],
): SemanticSourceAdmissionDecision {
  const decision = evaluateSemanticSourceAdmission({
    candidate: {
      sourceFamily: input.sourceFamily,
      sourceObjectRefId: input.sourceObjectRefId,
      sourceAccountId: snapshot?.sourceAccountId ?? null,
      externalContainerIds: snapshot?.externalContainerIds ?? [],
      direction: snapshot?.direction ?? 'inbound',
      occurredAt: snapshot?.occurredAt ?? new Date(0),
      parties: snapshot ? emailParties(snapshot) : [],
      hardBlocks,
    },
    rules: input.rules,
    ignoreHistoryWindow: input.ignoreHistoryWindow,
  })
  return snapshot?.attachment && decision.admitted && !attachmentAllowed(snapshot, decision, input.rules)
    ? { ...decision, admitted: false }
    : decision
}

function replayMissingEmail(input: SemanticSourceAdmissionReadInput & SemanticSourceAdmissionReadOptions & {
  object: SemanticSourceAdmissionObjectSnapshot
  sourceFamily: SemanticSourceAdmissionEmailFamily
  rules: readonly SemanticSourceAdmissionRule[]
}): SemanticSourceAdmissionReadResult['origin'] {
  const mail = input.policySnapshot?.mail
  const saved = mail && typeof mail === 'object' && !Array.isArray(mail)
    ? mail as Readonly<Record<string, unknown>>
    : undefined
  const sender = normalizedEmail(saved?.sender_email)[0] ?? null
  const timestamp = typeof saved?.mail_date === 'string' ? Date.parse(saved.mail_date) : NaN
  const occurredAt = Number.isFinite(timestamp) ? new Date(timestamp) : null
  const rules = input.rules.filter(({ isCurrent, overrides, selector }) =>
    isCurrent && overrides.enabled &&
    (selector.sourceObjectRefId === null || selector.sourceObjectRefId === input.object.objectRefId) &&
    (selector.sourceAccountId === null || selector.sourceAccountId === input.object.sourceAccountId)
  )
  if (rules.some(rule => {
    const { selector } = rule
    return selector.externalContainerId !== null || selector.direction !== 'any' ||
    (selector.partyRole !== 'any' && (selector.partyRole !== 'sender' || !sender)) ||
    (!occurredAt && needsSourceDate(rule, input.ignoreHistoryWindow))
  })) return null
  const decision = evaluateSemanticSourceAdmission({
    candidate: {
      sourceFamily: input.sourceFamily,
      sourceObjectRefId: input.object.objectRefId,
      sourceAccountId: input.object.sourceAccountId ?? null,
      externalContainerIds: [],
      direction: 'inbound',
      occurredAt: occurredAt ?? new Date(0),
      parties: sender ? [{ role: 'sender', emailNorm: sender }] : [],
      hardBlocks: [],
    },
    rules,
    ignoreHistoryWindow: input.ignoreHistoryWindow,
  })
  return decision.admitted ? { occurredAt, sender } : null
}

function emailOrigin(snapshot: SemanticSourceAdmissionEmailSnapshot) {
  return { occurredAt: snapshot.occurredAt, sender: snapshot.senderEmailNorms[0] ?? null }
}

function emailParties(
  snapshot: SemanticSourceAdmissionEmailSnapshot
): Array<{ role: 'sender' | 'recipient' | 'counterparty'; emailNorm: string }> {
  const senders = normalizedEmailList(snapshot.senderEmailNorms)
  const recipients = normalizedEmailList(snapshot.recipientEmailNorms)
  const owned = new Set(normalizedEmailList(snapshot.mailboxOwnedEmailNorms))
  const counterparties = [
    ...new Set([...senders, ...recipients].filter((email) => !owned.has(email))),
  ]
  return [
    ...senders.map((emailNorm) => ({ role: 'sender' as const, emailNorm })),
    ...recipients.map((emailNorm) => ({ role: 'recipient' as const, emailNorm })),
    ...counterparties.map((emailNorm) => ({ role: 'counterparty' as const, emailNorm })),
  ]
}

function attachmentAllowed(
  snapshot: SemanticSourceAdmissionEmailSnapshot,
  decision: SemanticSourceAdmissionDecision,
  rules: readonly SemanticSourceAdmissionRule[]
): boolean {
  if (!snapshot.attachment || !decision.ruleId) return true
  const rule = rules.find((candidate) => candidate.id === decision.ruleId)
  if (!rule || rule.overrides.includeAttachments === false) return false
  const mimeAllowlist = rule.overrides.attachmentMimeAllowlist
  if (
    mimeAllowlist !== null &&
    (!snapshot.attachment.mimeType || !mimeAllowlist.includes(snapshot.attachment.mimeType))
  ) {
    return false
  }
  const maxBytes = rule.overrides.maxAttachmentBytes
  return (
    maxBytes === null ||
    (snapshot.attachment.sizeBytes !== null && snapshot.attachment.sizeBytes <= maxBytes)
  )
}

function normalizedEmailList(value: unknown): string[] {
  return [...new Set(arrayValue(value).flatMap(normalizedEmail))].sort()
}

function normalizedEmail(value: unknown): string[] {
  if (typeof value !== 'string') return []
  const email = value.trim().toLowerCase()
  return email.includes('@') && !email.startsWith('@') && !email.endsWith('@') ? [email] : []
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === null || value === undefined ? [] : [value]
}

function objectHardBlock(
  object: SemanticSourceAdmissionObjectSnapshot
): SemanticSourceAdmissionHardBlock | null {
  return objectHardBlocks(object)[0] ?? null
}

function objectHardBlocks(
  object: SemanticSourceAdmissionObjectSnapshot
): SemanticSourceAdmissionHardBlock[] {
  const blocks: SemanticSourceAdmissionHardBlock[] = []
  if (!['tenant', 'scope'].includes(object.visibilityScope)) blocks.push('wrong_scope')
  if (object.deleted) blocks.push('source_deleted')
  if (object.noAiUsage) blocks.push('no_ai_usage')
  return blocks
}

function policyHash(revision: string): string {
  return createHash('sha256')
    .update(JSON.stringify({ schema: 'sara.semantic-source-policy.v1', revision }))
    .digest('hex')
}
