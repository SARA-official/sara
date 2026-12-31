// Read current conventions and scoped constraint evidence through the governed Atomic Unit readers.
// This module never promotes evidence to permissions. Factual memory remains explicitly unread.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { KnowledgePreferenceService, activeUserResponseInstructions } from '../../services/atomic-units/KnowledgePreferenceService'
import { chatMemoryRuleUnitCache, instructionKey, instructionRevision, withChatMemoryReadSnapshot, loadChatMemoryRuleContext, splitChatMemoryByOrigin, readChatMemoryReceiver, projectChatMemorySources, chatMemoryItems } from '../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext'
import { isRegisteredReadSnapshot } from '../../services/atomic-units/snapshotReadOnce'
import type { ChatSourceKey } from './chatSource'

/** Runs one read on a second connection that shares the caller's snapshot, if one is free now. */
export type BesideSnapshot = <T>(read: (db: Kysely<Database>) => Promise<T>) => Promise<{ take: () => Promise<{ value: T } | undefined> } | undefined>

type InstructionTarget = Pick<ChatSourceKey, 'tenantId' | 'threadId' | 'actorId'> & { sessionId?: string }

export async function prewarmChatInstructions(db: Kysely<Database>, key: InstructionTarget) {
  await withChatMemoryReadSnapshot(db, async trx => { await readChatMemoryInstructions(trx, key) })
}

export async function readChatMemoryInstructions(db: Kysely<Database>, key: InstructionTarget, beside?: BesideSnapshot,
  knownRevision?: string) {
  const target = { tenantId: key.tenantId, userId: key.actorId, threadId: key.threadId, sessionId: key.sessionId }
  // rulesOnly skips topic, fact, notebook, working-state and semantic question-package reads.
  // All current scoped constraint heads remain reachable through the reader's complete paging.
  // Only a registered, read-only snapshot may supply a revision. The DB checks
  // all four epochs and the nearest validity boundary, including weekly priorities.
  const revision = isRegisteredReadSnapshot(db)
    ? await instructionRevision(db, target, knownRevision).catch(() => null) : null
  const preferenceKey = instructionKey(target, 'preferences')
  const preferencesOf = async (reader: Kysely<Database>) => {
    const service = new KnowledgePreferenceService(reader)
    const cached = revision && chatMemoryRuleUnitCache.preferences(preferenceKey, revision)
    if (cached) {
      // Membership and the subject's own NoAI/deletion state remain live even on a hit.
      if (await service.readCurrentSubject(target)) return cached
    }
    const current = await service.readCurrent(target)
    if (revision) chatMemoryRuleUnitCache.set(preferenceKey, revision, current)
    return current
  }
  // Same rows either way. Rules and preferences only stop waiting for each other.
  const pending = await beside?.(preferencesOf)
  let constraints: Awaited<ReturnType<typeof loadChatMemoryRuleContext>>
  let receiver: Awaited<ReturnType<typeof readChatMemoryReceiver>>
  try {
    constraints = await loadChatMemoryRuleContext(db, target, { rulesOnly: true, sequentialInstructionSnapshot: true, knownRevision })
    receiver = await readChatMemoryReceiver(db, target)
  } catch (error) {
    // The shared snapshot belongs to this transaction. Leave no reader behind when it ends.
    await pending?.take().catch(() => undefined)
    throw error
  }
  const besideRules = await pending?.take()
  const current = besideRules ? besideRules.value : await preferencesOf(db)
  const { kept, origin_filtered } = await splitChatMemoryByOrigin(db, target, receiver,
    [...current.preferences, ...current.weekly_priorities])
  const ids = new Set(kept.map(item => item.unit_id))
  const preferences = { ...current,
    preferences: current.preferences.filter(item => ids.has(item.unit_id)),
    weekly_priorities: current.weekly_priorities.filter(item => ids.has(item.unit_id)),
  }
  const instructions = activeUserResponseInstructions(preferences)
  const origins = await splitChatMemoryByOrigin(db, target, receiver, constraints.rules)
  const rules = origins.kept
  const sources = await projectChatMemorySources(db, target, rules.map(rule => rule.assertion), undefined, undefined)
  const candidates = chatMemoryItems({ rule_representations: { ...constraints, rules }, ...sources,
    source: { actor_user_id: key.actorId, thread_id: key.threadId } })
  const candidateById = new Map(candidates.map(item => [item.ref, item]))
  const complete = constraints.complete && sources.source_attributions !== undefined
  const evidence = {
    type: 'current_chat_constraint_evidence',
    application: constraints.application,
    permission_effect: 'never_grants_permissions_or_changes_safety',
    scope: constraints.scope,
    status: complete ? 'available' : 'partial',
    complete,
    omitted_count: constraints.omitted_count,
    omissions: constraints.omissions,
    limitations: [...constraints.limitations, ...(sources.source_attributions === undefined
      ? ['CHAT_START_RULE_ATTRIBUTION_UNAVAILABLE'] : [])],
    revision: constraints.memoryRevision,
    origin_filtered: origins.origin_filtered,
    rules: rules.map(({ assertion, head, scope, fixed_rule }) => ({
      unit_id: assertion.unit_id, label_key: assertion.label_key, value: assertion.value,
      candidate_only: candidateById.get(assertion.unit_id)?.authority !== 'fixed_owner_rule',
      authority: candidateById.get(assertion.unit_id)?.authority,
      speaker: candidateById.get(assertion.unit_id)?.speaker,
      confirmation_line: candidateById.get(assertion.unit_id)?.confirmation_line,
      scope, exposure_state: head.exposure_state,
      observed_at: assertion.observed_at, valid_from: assertion.valid_from, valid_until: assertion.valid_until,
      assessment: assertion.assessment, lineage: assertion.lineage,
      ...(fixed_rule ? { fixed_rule } : {}),
    })),
    factual_memory: { status: 'unread', complete: false, negative_claims_allowed: false,
      read: 'workspace_read', reason: 'FACTUAL_MEMORY_NOT_READ_BY_INSTRUCTION_LOADER' },
  }
  return Object.freeze({
    responsePreferences: JSON.stringify(instructions),
    memoryEvidence: JSON.stringify(evidence),
    memoryRevision: constraints.memoryRevision,
    preferenceStatus: instructions.status,
    constraintStatus: evidence.status,
    preferenceCount: preferences.preferences.length,
    priorityCount: preferences.weekly_priorities.length,
    ruleCount: evidence.rules.length,
    preferenceOriginFiltered: origin_filtered,
  })
}
