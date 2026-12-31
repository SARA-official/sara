import { readCurrentClaimHead } from '../../db/repositories/atomicUnitLookups'
import { readExactMailContextScope } from './ExactMailContextSource'
import { createHash } from 'node:crypto'

import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import type { CanonicalAgentContextTrust } from '../../toolbroker/harness/CanonicalAgentContextBuilder'
import { createAtomicContextSourceDisclosureSnapshotReader, type AtomicContextResponse, type AtomicContextResponseV2 } from './AtomicContextService'
import { ATOMIC_UNIT_AU5_CAPABILITIES } from './AtomicUnitAu5Routing'
import type {
  AtomicUnitConsumerCohort,
  AtomicUnitConsumerRouteDecision,
} from './AtomicUnitConsumerRoutingService'
import { atomicUnitConsumerRouteFenceMatches } from './AtomicUnitConsumerRoutingService'
import {
  AtomicUnitCanonicalAgentContextInjectionService,
  type AtomicUnitCanonicalAgentContextInjection,
  type AtomicUnitCanonicalAgentContextInput,
} from './AtomicUnitCanonicalAgentContextInjectionService'
import {
  ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS,
  buildChatContextSemanticResolutionRequest,
  chatContextRouteRevision,
  type AtomicUnitChatOrigin,
  type AtomicUnitChatContextSemanticSource,
} from './AtomicUnitChatContextSemanticSource'
import type { AtomicSemanticClaim } from './AtomicUnitSemanticResolutionContracts'
import type { AtomicSemanticResolutionResult } from './AtomicUnitSemanticResolutionFacade'

function trust(authority: string): CanonicalAgentContextTrust {
  if (['user_explicit', 'user_confirmed', 'explicit_user_message'].includes(authority)) {
    return 'user_context'
  }
  if (['canonical_source', 'coreengine_result', 'tenant_internal_structured'].includes(authority)) {
    return 'system_derived'
  }
  return 'external_observation'
}

function memoryProvenanceText(value: string, authority: string): string {
  if (['user_explicit', 'user_confirmed'].includes(authority)) return `[stated by owner] ${value}`
  if (['source_explicit', 'model_inferred', 'corroborated_observation'].includes(authority)) return `[derived by SARA] ${value}`
  return value
}

function render(value: unknown): string {
  return (JSON.stringify(value) ?? 'null').slice(0, 2_000)
}

type AtomicContextAssertion = AtomicContextResponse['units'][number]['assertion']

function sourceRefs(assertion: AtomicContextAssertion): string[] {
  return [
    ...assertion.lineage.sources.map(
      (source) =>
        `object_ref:${source.object_ref_id}@${source.source_version}#${source.address_hash}`
    ),
    ...assertion.lineage.evidence_refs.map(
      (evidence) =>
        `evidence:${evidence.object_ref_id}@${evidence.source_version}#${evidence.address_hash}:${evidence.locator_type}:${evidence.visibility_scope}:${evidence.trust_tier}`
    ),
  ]
}

function lineageKey(assertion: AtomicContextAssertion): string {
  return [
    assertion.unit_id,
    assertion.lineage.semantic_fingerprint,
    assertion.lineage.canonical_meaning_hash,
    assertion.lineage.source_set_hash,
    assertion.lineage.evidence_set_hash,
    ...sourceRefs(assertion).sort(),
  ].join('|')
}

/**
 * Compatibility mapping from a raw context-read response. Retained for the fixture and shadow
 * paths that still hold such a response; the live canary path no longer produces one (AU5 C11).
 */
export function toCanonicalAgentAtomicContext(
  response: AtomicContextResponse | AtomicContextResponseV2,
  historical?: AtomicContextResponseV2
): AtomicUnitCanonicalAgentContextInput {
  const currentUnits =
    response.schema === 'sara.atomic-context-result.v2' ? response.current.units : response.units
  const contradictions =
    response.schema === 'sara.atomic-context-result.v2'
      ? response.current.contradictions
      : response.contradictions
  const responseEvents = response.schema === 'sara.atomic-context-result.v2' ? response.events : []
  const mergedEvents = [...responseEvents, ...(historical?.events ?? [])]
  const seenLineages = new Set<string>()
  const units = currentUnits.filter(({ assertion }) => {
    const key = lineageKey(assertion)
    if (seenLineages.has(key)) return false
    seenLineages.add(key)
    return true
  })
  const events = mergedEvents.filter((event) => {
    const key = lineageKey(event.assertion)
    if (seenLineages.has(key)) return false
    seenLineages.add(key)
    return true
  })
  return {
    schema: response.schema,
    units: units.map(({ assertion }) => ({
      unit_id: assertion.unit_id,
      label_key: assertion.label_key,
      rendered_value: memoryProvenanceText(render(assertion.value), assertion.assessment.authority_class),
      trust: trust(assertion.assessment.authority_class),
      source_refs: sourceRefs(assertion),
    })),
    events: events.map((event) => ({
      event_id: event.event_id,
      observed_at: event.observed_at,
      label_key: event.assertion.label_key,
      rendered_value: memoryProvenanceText(render(event.assertion.value), event.assertion.assessment.authority_class),
      trust: trust(event.assertion.assessment.authority_class),
      source_refs: sourceRefs(event.assertion),
    })),
    contradictions: contradictions.map((group) => ({
      contradiction_group_id: group.contradiction_group_id,
      rendered_values: group.assertions.map((assertion) => memoryProvenanceText(render(assertion.value), assertion.assessment.authority_class)),
      source_refs: [...new Set(group.assertions.flatMap(sourceRefs))],
    })),
    coverage: {
      status: response.coverage.status,
      limitations: [
        ...response.coverage.limitations,
        ...response.limitations,
        ...(historical?.limitations ?? []),
      ],
    },
    omissions: {
      total_count:
        response.omissions.total_count +
        (response.schema === 'sara.atomic-context-result.v2'
          ? response.omissions.historical_event_count
          : 0) +
        (historical?.omissions.historical_event_count ?? 0),
    },
    continuation_ref: historical?.events_continuation_ref ?? response.continuation_ref,
  }
}

function claimSourceRefs(claim: AtomicSemanticClaim): string[] {
  return [
    ...claim.source_refs.map(
      (source) => `object_ref:${source.object_ref}@${source.version ?? 'unversioned'}#${source.ref}`
    ),
    ...claim.evidence_refs.map(
      (evidence) =>
        `evidence:${evidence.object_ref}@${evidence.version ?? 'unversioned'}#${evidence.ref}`
    ),
  ]
}

/**
 * The frozen semantic result rendered as canonical-agent context (AU5 C11, D5).
 *
 * Exact mapping: `current` claims are units, `historical` claims are events (the frozen contract
 * carries no event timestamp, so `observed_at` is null and the renderer omits it), contested
 * claims surface through `contradictions` grouped by cardinality key. Coverage and omissions are
 * the result's own statuses and counts, never re-derived.
 */
export function semanticResultToCanonicalAgentContext(
  result: AtomicSemanticResolutionResult,
  recoveryRef?: string | null
): AtomicUnitCanonicalAgentContextInput {
  const units: AtomicUnitCanonicalAgentContextInput['units'][number][] = []
  const events: NonNullable<AtomicUnitCanonicalAgentContextInput['events']>[number][] = []
  const contestedGroups = new Map<string, AtomicSemanticClaim[]>()
  for (const claim of result.semantic_claims) {
    if (claim.current_state === 'current') {
      units.push({
        unit_id: claim.claim_id,
        label_key: claim.label.key,
        rendered_value: memoryProvenanceText(claim.rendered_content, claim.authority_class),
        trust: trust(claim.authority_class),
        source_refs: claimSourceRefs(claim),
      })
    } else if (claim.current_state === 'historical') {
      events.push({
        event_id: claim.claim_id,
        observed_at: null,
        label_key: claim.label.key,
        rendered_value: memoryProvenanceText(claim.rendered_content, claim.authority_class),
        trust: trust(claim.authority_class),
        source_refs: claimSourceRefs(claim),
      })
    } else {
      const key = claim.semantic_identity.cardinality_key ?? claim.label.key
      contestedGroups.set(key, [...(contestedGroups.get(key) ?? []), claim])
    }
  }
  const contradictions = [
    ...result.contradictions.map((group) => ({
      contradiction_group_id: group.contradiction_group_id,
      rendered_values: group.assertions.map((assertion) => memoryProvenanceText(render(assertion.value), assertion.assessment.authority_class)),
      source_refs: [...new Set(group.assertions.flatMap(sourceRefs))],
    })),
    ...[...contestedGroups.entries()].map(([key, claims]) => ({
      contradiction_group_id: `contested:${key}`,
      rendered_values: claims.map((claim) => memoryProvenanceText(claim.rendered_content, claim.authority_class)),
      source_refs: [...new Set(claims.flatMap(claimSourceRefs))],
    })),
  ]
  const limitations = new Set<string>()
  for (const bucket of Object.values(result.coverage)) {
    if (bucket.status === 'disabled') continue
    for (const limitation of bucket.limitations) limitations.add(limitation)
  }
  for (const omission of result.omissions) limitations.add(omission.reason_code)
  return {
    schema: 'sara.atomic-context-result.v2',
    units,
    events,
    contradictions,
    coverage: { status: result.status, limitations: [...limitations] },
    omissions: {
      total_count: result.omissions.reduce((sum, omission) => sum + omission.count, 0),
    },
    continuation_ref: result.continuations?.historical ?? result.continuations?.current ?? null,
    recovery_ref: recoveryRef ?? null,
  }
}

function legacyCollectionRecoveryRef(
  input: Readonly<{
    tenant_id: string
    chat_thread_id: string
    subject_ref: string
    route: Readonly<AtomicUnitConsumerRouteDecision>
    result: AtomicSemanticResolutionResult
    read_max_chars: number
    exact_mail_run_id?: string
    subject_scope?: readonly { object_ref_id: string; selection_reason: 'active_thread' | 'selected_object' | 'current_run' }[]
  }>
): string {
  const { result, route } = input
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        tenant_id: input.tenant_id,
        chat_thread_id: input.chat_thread_id,
        subject_ref: input.subject_ref,
        ...(input.exact_mail_run_id ? { exact_mail_run_id: input.exact_mail_run_id } : {}),
        ...(input.subject_scope ? { subject_scope: input.subject_scope } : {}),
        cell_id: route.cell.cell_id,
        cohort: route.cohort,
        read_max_chars: input.read_max_chars,
        rollout_decision_revision: route.rollout.decision_revision,
        fences: result.fences,
        claims: result.semantic_claims
          .filter(
            (claim) =>
              (input.subject_scope ? input.subject_scope.some(ref => ref.object_ref_id === claim.subject_ref) : claim.subject_ref === input.subject_ref) &&
              claim.claim_id.trim().length > 0 &&
              claim.label.key.trim().length > 0 &&
              claim.rendered_content.trim().length > 0 &&
              claim.source_refs.length + claim.evidence_refs.length > 0
          )
          .map((claim) => ({
            claim_id: claim.claim_id,
            unit_ref: claim.unit_ref,
            subject_ref: claim.subject_ref,
            current_state: claim.current_state,
            rendered_content: claim.rendered_content,
            label: claim.label,
            semantic_identity: claim.semantic_identity,
            source_refs: claim.source_refs,
            evidence_refs: claim.evidence_refs,
            source_set_hash: claim.source_set_hash,
            evidence_set_hash: claim.evidence_set_hash,
          })),
      })
    )
    .digest('hex')
  const reasons = { active_thread: 't', selected_object: 's', current_run: 'r' }
  const scope = input.subject_scope ? '.sr1.' + Buffer.from(JSON.stringify(input.subject_scope.map(ref =>
    [ref.object_ref_id, reasons[ref.selection_reason]]))).toString('base64url') : ''
  return `atomic_claims:${route.cohort === 'canary' ? 'k' : 'c'}:${input.read_max_chars}:${digest}${scope}${input.exact_mail_run_id ? `.mr1.${input.exact_mail_run_id}` : ''}`
}

// Recovery binds authority, not the changing collection snapshot. The sr1 payload stays
// opaque to the broker; v1 receipts below retain their original strict snapshot contract.
function collectionRecoveryRef(input: Readonly<{
  tenant_id: string
  user_id: string
  chat_thread_id: string
  subject_ref: string
  route: Readonly<AtomicUnitConsumerRouteDecision>
  read_max_chars: number
  exact_mail_run_id?: string
  subject_scope: readonly { object_ref_id: string; selection_reason: 'active_thread' | 'selected_object' | 'current_run' }[]
}>): string {
  const { route } = input
  const digest = createHash('sha256').update(JSON.stringify({
    version: 2,
    tenant_id: input.tenant_id,
    user_id: input.user_id,
    chat_thread_id: input.chat_thread_id,
    subject_ref: input.subject_ref,
    subject_scope: input.subject_scope,
    read_max_chars: input.read_max_chars,
    exact_mail_run_id: input.exact_mail_run_id ?? null,
    route: {
      tenant_id: route.tenant_id,
      cohort: route.cohort,
      cell: Object.entries(route.cell).sort(([a], [b]) => a.localeCompare(b)),
      primary_read: route.primary_read,
      shadow_read_enabled: route.shadow_read_enabled,
      fallback_allowed: route.fallback_allowed,
      stage: route.rollout.stage,
      state: route.rollout.state,
      decision_id: route.rollout.decision_id,
      decision_revision: route.rollout.decision_revision,
      consumer_read_enabled: route.rollout.consumer_read_enabled,
      emergency_disabled: route.rollout.emergency_disabled,
    },
  })).digest('hex')
  const reasons = { active_thread: 't', selected_object: 's', current_run: 'r' }
  const scope = Buffer.from(JSON.stringify({ v: 2,
    refs: input.subject_scope.map(ref => [ref.object_ref_id, reasons[ref.selection_reason]]) })).toString('base64url')
  return `atomic_claims:${route.cohort === 'canary' ? 'k' : 'c'}:${input.read_max_chars}:${digest}.sr1.${scope}${input.exact_mail_run_id ? `.mr1.${input.exact_mail_run_id}` : ''}`
}

function unavailableContext(reason: string): AtomicUnitCanonicalAgentContextInput {
  return {
    schema: 'sara.atomic-context-result.v1',
    units: [],
    contradictions: [],
    coverage: { status: 'unavailable', limitations: [reason] },
    omissions: { total_count: 0 },
    continuation_ref: null,
  }
}

/** Read availability only; this is not a disclosure grant or a replacement source receipt. */
export type AtomicUnitCanonicalContextSourceRead =
  | { status: 'not_attempted' }
  | { status: 'available' }
  | { status: 'unavailable'; reason: 'actor_unavailable' | 'thread_scope_unavailable' |
      'subject_scope_unavailable' | 'subject_scope_exceeds_bound' | 'semantic_read_unavailable' |
      'semantic_context_unavailable'; code: string }

type AtomicUnitDisclosureBlockReason = 'exact_mail_proof' | 'thread_scope' | 'route_fence' |
  'contradiction_lineage' | 'chat_origins' | 'policy_snapshot' | 'claim_disclosure_changed' | 'disclosure_check_failed'

export type AtomicUnitContextDisclosure =
  | { allowed: true; reason: 'claim_disclosure_changed' | null; deniedUnitRefs: readonly string[] }
  | { allowed: false; reason: AtomicUnitDisclosureBlockReason; deniedUnitRefs: readonly string[] }

export function isDeniedAtomicContextItem(
  item: AtomicUnitCanonicalAgentContextInjection['items'][number], deniedUnitRefs: ReadonlySet<string>
): boolean {
  const ref = item.refs?.[0]
  return Boolean(ref && (ref.startsWith('atomic_unit:') || ref.startsWith('atomic_event:')) &&
    deniedUnitRefs.has(ref.slice(ref.indexOf(':') + 1)))
}

export interface AtomicUnitCanonicalAgentContextLoadResult<Disclosure = boolean> extends AtomicUnitCanonicalAgentContextInjection {
  /** The one Broker run behind this injection, to be attached once the agent run row exists. */
  broker_run_id: string | null
  /**
   * AU5 C13-a: the Broker run carrying the injection ENVELOPE (cell, stage, decision, counts, cap).
   * Written on every turn the host ran, including the disabled and fallback paths where
   * `broker_run_id` above is null because no read ever happened. Null only when the recorder itself
   * could not write -- which the turn then discloses as "not recorded", never as "nothing missing".
   */
  injection_run_id: string | null
  /** Exact read outcome, retained separately from later source disclosure authorization. */
  source_read?: AtomicUnitCanonicalContextSourceRead
  /** Authorized chat provenance for the frozen claims carried by this load. */
  chat_origins: readonly AtomicUnitChatOrigin[]
  /** Exact governed collection reference, even when the prompt budget omitted nothing. */
  recovery_ref: string | null
  /** Retains original claim lineage; current policy metadata only, never another semantic read. */
  revalidateDisclosure?: () => Promise<Disclosure>
  recordDelivery?: (items: AtomicUnitCanonicalAgentContextInjection['items'], deniedUnitRefs?: ReadonlySet<string>) => Promise<string | null>
}

export type AtomicUnitChatKnowledgeLoad = AtomicUnitCanonicalAgentContextLoadResult<AtomicUnitContextDisclosure>

type ChatKnowledgeItem = AtomicUnitChatKnowledgeLoad['items'][number]

export function knowledgeWithDisclosureOmissions(item: ChatKnowledgeItem): ChatKnowledgeItem {
  const coverage = JSON.parse(item.content)
  return { ...item, content: JSON.stringify({ ...coverage,
    status: coverage.status === 'complete' ? 'partial' : coverage.status,
    limitations: [...coverage.limitations, 'claim_disclosure_changed'],
  }) }
}

type ChatKnowledgeDisclosureProof = {
  items: string[]
  origins: string[]
}

function knowledgeDisclosureHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export async function readChatKnowledgeDisclosure(load: AtomicUnitChatKnowledgeLoad) {
  const disclosure = await load.revalidateDisclosure?.()
  if (!disclosure?.allowed) return { allowed: false as const, reason: disclosure?.reason ?? 'disclosure_check_failed' }
  const denied = new Set(disclosure.deniedUnitRefs)
  const items = load.items.filter(item => !isDeniedAtomicContextItem(item, denied))
  const chatOrigins = load.chat_origins.filter(origin =>
    !denied.has(origin.claim_id) && !(origin.unit_ref && denied.has(origin.unit_ref)))
  const originsByHash = new Map(chatOrigins.map(origin => [knowledgeDisclosureHash(origin), origin]))
  const includedUnits = items.filter(item => item.refs?.[0]?.startsWith('atomic_unit:')).length
  const omittedHistorical = load.items.filter(item => item.refs?.[0]?.startsWith('atomic_event:') &&
    isDeniedAtomicContextItem(item, denied)).length
  const proof: ChatKnowledgeDisclosureProof = {
    items: items.filter(item => item.kind !== 'coverage').map(knowledgeDisclosureHash),
    origins: [...originsByHash.keys()],
  }
  const promptItems = denied.size ? items.map(item =>
    item.kind === 'coverage' ? knowledgeWithDisclosureOmissions(item) : item) : items
  return { allowed: true as const, reason: disclosure.reason, denied, items, promptItems, chatOrigins, proof, originsByHash,
    coverage: { included_unit_count: includedUnits, omitted_item_count: load.omitted_item_count + load.items.length - items.length,
      omitted_unit_count: load.omitted_unit_count + load.included_unit_count - includedUnits + omittedHistorical,
      continuation_ref: load.continuation_ref } }
}

/** Recheck the supplied facts and origins against the current disclosure of the same collection. */
export function containsChatKnowledgeDisclosure(
  current: ChatKnowledgeDisclosureProof, supplied: unknown
): supplied is ChatKnowledgeDisclosureProof {
  if (!supplied || typeof supplied !== 'object' || !('items' in supplied) || !('origins' in supplied)) return false
  const items = new Set(current.items)
  const origins = new Set(current.origins)
  return Array.isArray(supplied.items) && supplied.items.every(hash => items.has(hash)) &&
    Array.isArray(supplied.origins) && supplied.origins.every(hash => origins.has(hash))
}

/**
 * Host of the canonical-agent context injection (AU5 C11 cell `au5.c11.canonical-agent-context.v1`).
 *
 * The one read behind it is the same Broker-owned semantic resolution the chat context resolver
 * consumes (convergence rule): the host builds the request for its own consumer key and capability,
 * hands it to the shared source exactly once, and renders the frozen result. It performs no
 * context read of its own.
 */
export class AtomicUnitCanonicalAgentContextHost {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly semantic: Pick<
      AtomicUnitChatContextSemanticSource,
      'resolveSemantic' | 'attachAgentSessionRun'
    > &
      Partial<
        Pick<
          AtomicUnitChatContextSemanticSource,
          'recordCanonicalAgentInjection' | 'revalidateChatOrigins'
        >
      >,
    private readonly injection: AtomicUnitCanonicalAgentContextInjectionService
  ) {}

  /** A missing fresh-thread ref is not a denied ref; actor/thread access remains mandatory. */
  private async readThreadScope(input: { tenant_id: string; user_id: string | null; chat_thread_id: string }) {
    try {
      if (!input.user_id) return { allowed: false, subject: null }
      const [{ TenantAccessService }, { ChatService }] = await Promise.all([
        import('../TenantAccessService'), import('../ChatService'),
      ])
      const actor = await new TenantAccessService({ db: this.db }).resolveTenantContextForRead({
        userId: input.user_id, requestedTenantId: input.tenant_id,
      })
      if (actor.tenantId !== input.tenant_id) return { allowed: false, subject: null }
      const thread = await new ChatService(this.db).getThreadById(input.chat_thread_id, input.tenant_id, input.user_id)
      if (!thread || thread.is_archived) return { allowed: false, subject: null }
      const subject = await this.db.selectFrom('object_ref').select(['id', 'deleted_at', 'no_ai_usage'])
        .where('tenant_id', '=', input.tenant_id).where('object_type', '=', 'chat_thread')
        .where('object_id', '=', input.chat_thread_id).executeTakeFirst()
      return { allowed: !subject || (subject.deleted_at === null && subject.no_ai_usage === false), subject: subject ?? null }
    } catch {
      console.warn('[Chat knowledge]', { event: 'failure', phase: 'thread_access', reason: 'thread_access_check_failed',
        thread_id: input.chat_thread_id })
      return { allowed: false, subject: null }
    }
  }

  private async completeInjection(input: Readonly<{
    tenant_id: string
    user_id: string | null
    chat_thread_id: string
    cohort: AtomicUnitConsumerCohort
    prompt_budget_chars: number
    exact_mail_run_id?: string
    agent_session_id?: string | null
    agent_session_run_id?: string | null
    defer_injection_receipt: boolean
    require_delivered_items: boolean
    recovery_ref: string | null
    injection: AtomicUnitCanonicalAgentContextInjection
    broker_run_id: string | null
    chat_origins: readonly AtomicUnitChatOrigin[]
    original_claims: readonly AtomicSemanticClaim[]
    contradiction_lineage: readonly { object_ref: string; version: string; source_hash: string }[]
    original_route: Readonly<AtomicUnitConsumerRouteDecision> | null
    mail_proof: string | null
    source_read: AtomicUnitCanonicalContextSourceRead
  }>): Promise<AtomicUnitChatKnowledgeLoad> {
    let injectionRunId: string | null = null
    let deliveryRecorded = false
    const recordDelivery = async (
      candidates: AtomicUnitCanonicalAgentContextInjection['items'], deniedUnitRefs?: ReadonlySet<string>
    ) => {
      if (deliveryRecorded) return injectionRunId
      const items = input.injection.items.filter(item => candidates.some(candidate =>
        candidate.content === item.content && candidate.kind === item.kind &&
        JSON.stringify(candidate.refs) === JSON.stringify(item.refs)))
      const deniedItems = deniedUnitRefs?.size ? input.injection.items.filter(item =>
        !items.includes(item) && isDeniedAtomicContextItem(item, deniedUnitRefs)) : []
      const includedUnits = items.filter(item => item.refs?.[0]?.startsWith('atomic_unit:')).length
      if (input.require_delivered_items && items.length === 0) return injectionRunId
      deliveryRecorded = true
      // Receipt failure must not strip the already-built injection from the turn.
      try {
        injectionRunId =
          (await this.semantic.recordCanonicalAgentInjection?.({
            tenant_id: input.tenant_id,
            user_id: input.user_id,
            agent_session_id: input.agent_session_id ?? null,
            agent_session_run_id: input.agent_session_run_id ?? null,
            capability_id: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.id,
            capability_version: ATOMIC_UNIT_AU5_CAPABILITIES.canonicalAgentContext.version,
            cohort: input.cohort,
            prompt_budget_chars: input.prompt_budget_chars,
            injection: {
              ...input.injection,
              items,
              included_unit_count: includedUnits,
              omitted_item_count: input.injection.omitted_item_count + input.injection.items.length - items.length,
              omitted_unit_count: input.injection.omitted_unit_count + input.injection.included_unit_count -
                includedUnits + deniedItems.filter(item => item.refs?.[0]?.startsWith('atomic_event:')).length,
              ...(deniedItems.length ? { omission_reason: 'claim_disclosure_changed' as const } : {}),
            },
          })) ?? null
      } catch {
        console.warn('[Chat knowledge]', { event: 'failure', phase: 'receipt', reason: 'injection_receipt_failed',
          run_id: input.agent_session_run_id ?? null, thread_id: input.chat_thread_id })
        injectionRunId = null
      }
      return injectionRunId
    }
    if (!input.defer_injection_receipt) await recordDelivery(input.injection.items)

    const snapshotReader = createAtomicContextSourceDisclosureSnapshotReader(this.db)
    const policySnapshot = new Map<string, string>()
    const block = (reason: AtomicUnitDisclosureBlockReason): AtomicUnitContextDisclosure =>
      ({ allowed: false, reason, deniedUnitRefs: [] })
    const revalidateDisclosure = async (): Promise<AtomicUnitContextDisclosure> => {
      try {
        if (input.mail_proof !== null && input.exact_mail_run_id && input.user_id) {
          const current = await readExactMailContextScope(this.db, { tenantId: input.tenant_id,
            userId: input.user_id, threadId: input.chat_thread_id, runId: input.exact_mail_run_id })
          if (!current || current.proof !== input.mail_proof) return block('exact_mail_proof')
        }
        const route = await this.injection.resolveRoute(input.tenant_id, input.cohort)
        if (!(await this.readThreadScope(input)).allowed) return block('thread_scope')
        if (!input.user_id || !input.original_route || !route ||
            !atomicUnitConsumerRouteFenceMatches(input.original_route, route)) return block('route_fence')
        const userId = input.user_id
        // Compare policy only for the same source occurrence. A source change for one claim
        // must not look like a changed policy for all the claims left in the block.
        const policies = new Map<string, string>()
        const checkSource = async (key: string, source: {
          object_ref: string | null; version: string | null; source_hash: string | null
        }) => {
          if (!source.object_ref || !source.version || !source.source_hash) return false
          const current = await snapshotReader({ tenantId: input.tenant_id, userId,
            objectRefId: source.object_ref })
          if (!current || current.source_version !== source.version ||
              current.source_hash !== source.source_hash.toLowerCase()) return false
          policies.set(key, JSON.stringify(current))
          return true
        }
        for (const [index, source] of input.contradiction_lineage.entries()) {
          if (!await checkSource(`contradiction:${index}`, source)) return block('contradiction_lineage')
        }
        const deniedUnitRefs = new Set<string>()
        for (const [claimIndex, claim] of input.original_claims.entries()) {
          const lineage = [...claim.source_refs, ...claim.evidence_refs]
          let allowed = lineage.length > 0
          for (const [sourceIndex, source] of lineage.entries()) {
            if (!await checkSource(`claim:${claimIndex}:${sourceIndex}`, source)) allowed = false
          }
          if (allowed && claim.unit_ref && claim.current_state === 'current') {
            allowed = Boolean(await readCurrentClaimHead(this.db, input.tenant_id, claim.subject_ref, claim.unit_ref))
          }
          if (!allowed) {
            if (!claim.unit_ref) return block('claim_disclosure_changed')
            // Contested claims are rendered together as one contradiction, with no unit ref.
            if (claim.current_state === 'contested') return block('contradiction_lineage')
            deniedUnitRefs.add(claim.unit_ref)
            deniedUnitRefs.add(claim.claim_id)
          }
        }
        if (input.chat_origins.length > 0 &&
            (!this.semantic.revalidateChatOrigins ||
              !(await this.semantic.revalidateChatOrigins({ tenant_id: input.tenant_id,
                user_id: input.user_id, claims: input.original_claims, expected: input.chat_origins })))) {
          return block('chat_origins')
        }
        for (const [key, current] of policies) {
          if (policySnapshot.has(key) && policySnapshot.get(key) !== current) return block('policy_snapshot')
        }
        for (const [key, current] of policies) policySnapshot.set(key, current)
        return { allowed: true, reason: deniedUnitRefs.size ? 'claim_disclosure_changed' : null,
          deniedUnitRefs: [...deniedUnitRefs] }
      } catch {
        console.warn('[Chat knowledge]', { event: 'failure', phase: 'disclosure', reason: 'disclosure_check_failed',
          run_id: input.agent_session_run_id ?? null, thread_id: input.chat_thread_id })
        return block('disclosure_check_failed')
      }
    }
    return Object.freeze({ ...input.injection, broker_run_id: input.broker_run_id,
      injection_run_id: injectionRunId, chat_origins: input.chat_origins,
      recovery_ref: input.recovery_ref, source_read: input.source_read, revalidateDisclosure, recordDelivery })
  }

  /** Re-read the exact collection behind a C11 omission receipt through its original route. */
  async recoverClaimCollection(
    input: Readonly<{
      tenant_id: string
      user_id: string
      chat_thread_id: string
      recovery_ref: string
      cohort: AtomicUnitConsumerCohort
      agent_session_id?: string
      agent_session_run_id?: string
    }>
  ): Promise<{
    subject_ref: string
    claims: readonly AtomicSemanticClaim[]
    source_continuation_ref: string | null
    source_status: AtomicSemanticResolutionResult['status']
    injection: AtomicUnitCanonicalAgentContextLoadResult
    chatInjection: AtomicUnitChatKnowledgeLoad
  } | null> {
    const match = /^atomic_claims:(k|c):([1-9][0-9]{0,5}):([a-f0-9]{64})(?:\.sr1\.([A-Za-z0-9_-]+))?(?:\.mr1\.([0-9a-f-]{36}))?$/.exec(input.recovery_ref)
    if (!match) return null
    const readMaxChars = Number(match[2])
    if (readMaxChars > 100_000) return null
    const cohort: AtomicUnitConsumerCohort = match[1] === 'k' ? 'canary' : 'control'
    if (cohort !== input.cohort) return null
    const route = await this.injection.resolveRoute(input.tenant_id, cohort)
    if (!route || route.primary_read !== 'atomic') return null
    const threadScope = await this.readThreadScope(input)
    if (!threadScope.allowed) return null
    const subject = threadScope.subject
    let scope: Array<{ object_ref_id: string; selection_reason: 'active_thread' | 'selected_object' | 'current_run' }> | undefined
    let stableScope = false
    if (match[4]) {
      try {
        const payload = JSON.parse(Buffer.from(match[4], 'base64url').toString('utf8'))
        stableScope = !Array.isArray(payload) && payload?.v === 2 &&
          Object.keys(payload).length === 2 && Array.isArray(payload.refs)
        const encoded = stableScope ? payload.refs : payload
        const reasons = { t: 'active_thread', s: 'selected_object', r: 'current_run' } as const
        if (!Array.isArray(encoded) || encoded.length < 1 || encoded.length > 50 ||
            Buffer.from(JSON.stringify(payload)).toString('base64url') !== match[4]) return null
        scope = encoded.map((entry: unknown) => {
          if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' ||
              !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(entry[0]) ||
              !['t', 's', 'r'].includes(entry[1])) throw new Error('invalid scope')
          return { object_ref_id: entry[0], selection_reason: reasons[entry[1] as keyof typeof reasons] }
        })
        if (new Set(scope.map(ref => ref.object_ref_id)).size !== scope.length ||
            scope.some((ref, index) => index > 0 && scope![index-1].object_ref_id >= ref.object_ref_id) ||
            scope.filter(ref => ref.selection_reason === 'active_thread').length > 1 ||
            scope.some(ref => ref.selection_reason === 'active_thread' && ref.object_ref_id !== subject?.id)) return null
      } catch { return null }
    }
    if (!scope && !subject) return null // Legacy receipts are still active-thread scoped.
    // Preserve the original scope even when its formerly absent thread ref is registered later.
    const anchor = scope?.find(ref => ref.selection_reason === 'active_thread')?.object_ref_id ?? scope?.[0].object_ref_id ?? subject!.id
    if (stableScope && collectionRecoveryRef({
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      chat_thread_id: input.chat_thread_id,
      subject_ref: anchor,
      route,
      subject_scope: scope!,
      read_max_chars: readMaxChars,
      ...(match[5] ? { exact_mail_run_id: match[5] } : {}),
    }) !== input.recovery_ref) return null
    const built = buildChatContextSemanticResolutionRequest({
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      consumer_key: 'canonical-agent-context',
      route,
      route_revision: chatContextRouteRevision('canonical-agent-context', route),
      query: input.chat_thread_id,
      subject_refs: scope?.map(ref => ref.object_ref_id) ?? [subject!.id],
      selection_reason: 'active_thread',
      working_context: {
        schema: 'sara.working-context.v1',
        items: [],
        omissions: { total_count: 0, reason_codes: [] },
      },
      max_claims: 50,
      max_chars: readMaxChars,
    })
    const request = scope ? { ...built, current_refs: scope } : built
    const mailScope = match[5] ? await readExactMailContextScope(this.db, { tenantId: input.tenant_id,
      userId: input.user_id, threadId: input.chat_thread_id, runId: match[5] }) : null
    if (match[5] && (!mailScope || scope?.some(ref =>
      ref.selection_reason === 'selected_object' ? !mailScope.normal_subject_ids.includes(ref.object_ref_id) :
      ref.selection_reason === 'current_run' ? !mailScope.subject_ids.includes(ref.object_ref_id) : false))) return null
    const read = await this.semantic.resolveSemantic({ request,
      ...(mailScope ? { exact_mail_scope: { sources: mailScope.sources,
        subject_ids: scope?.filter(ref => ref.selection_reason === 'current_run').map(ref => ref.object_ref_id) ?? [] } } : {}) })
    const currentRoute = await this.injection.resolveRoute(input.tenant_id, cohort)
    if (!read.outcome || !currentRoute || !atomicUnitConsumerRouteFenceMatches(route, currentRoute))
      return null
    const result = read.outcome.result
    if (!stableScope &&
      legacyCollectionRecoveryRef({
        tenant_id: input.tenant_id,
        chat_thread_id: input.chat_thread_id,
        subject_ref: anchor,
        route: currentRoute,
        result,
        read_max_chars: readMaxChars,
        ...(scope ? { subject_scope: scope } : {}),
        ...(match[5] ? { exact_mail_run_id: match[5] } : {}),
      }) !== input.recovery_ref
    )
      return null
    const claims = result.semantic_claims.filter(
      (claim) =>
        (scope ? scope.some(ref => ref.object_ref_id === claim.subject_ref) : claim.subject_ref === subject!.id) &&
        claim.claim_id.trim().length > 0 &&
        claim.label.key.trim().length > 0 &&
        claim.source_refs.length + claim.evidence_refs.length > 0 &&
        claim.rendered_content.trim().length > 0
    )
    const rawContext = semanticResultToCanonicalAgentContext(result, input.recovery_ref)
    // Preserve the original collection's coverage: a later thread-ref registration cannot rewrite
    // the limitation attached to a collection that was read from selected subjects only.
    const context = scope && !scope.some(ref => ref.selection_reason === 'active_thread')
      ? { ...rawContext, coverage: { ...rawContext.coverage, status: 'partial' as const,
          limitations: [...rawContext.coverage.limitations, 'The active chat thread has no registered object reference yet; only the explicitly selected subject scope was read.'] } }
      : rawContext
    let builderRouteExact = false
    const injection = await this.injection.buildFromReader({
      tenant_id: input.tenant_id,
      cohort,
      prompt_budget_chars: readMaxChars,
      read_context: async (builderRoute) => {
        builderRouteExact = atomicUnitConsumerRouteFenceMatches(currentRoute, builderRoute)
        return context
      },
    })
    const finalRoute = await this.injection.resolveRoute(input.tenant_id, cohort)
    if (!builderRouteExact || !injection.enabled || !finalRoute ||
        !atomicUnitConsumerRouteFenceMatches(currentRoute, finalRoute)) return null
    const contradictionLineage = result.contradictions.flatMap(group =>
      group.assertions.flatMap(assertion =>
        [...assertion.lineage.sources, ...assertion.lineage.evidence_refs].map(ref => ({
          object_ref: ref.object_ref_id, version: ref.source_version, source_hash: ref.source_hash,
        }))))
    const completed = await this.completeInjection({
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      chat_thread_id: input.chat_thread_id,
      cohort,
      prompt_budget_chars: readMaxChars,
      ...(match[5] ? { exact_mail_run_id: match[5] } : {}),
      agent_session_id: input.agent_session_id,
      agent_session_run_id: input.agent_session_run_id,
      defer_injection_receipt: true,
      require_delivered_items: true,
      recovery_ref: input.recovery_ref,
      injection,
      broker_run_id: read.broker_run_id,
      chat_origins: read.chat_origins ?? [],
      original_claims: result.semantic_claims,
      contradiction_lineage: contradictionLineage,
      original_route: currentRoute,
      mail_proof: mailScope?.proof ?? null,
      source_read: context.coverage.status === 'unavailable'
        ? { status: 'unavailable', reason: 'semantic_context_unavailable', code: 'ATOMIC_CONTEXT_READ_UNAVAILABLE' }
        : { status: 'available' },
    })
    return {
      subject_ref: anchor,
      claims,
      source_continuation_ref:
        result.continuations?.historical ?? result.continuations?.current ?? null,
      source_status: result.status,
      chatInjection: completed,
      injection: Object.freeze({
        ...completed,
        // Exact recovery callers present or compare the entire collection.
        revalidateDisclosure: async () => {
          const disclosure = await completed.revalidateDisclosure?.()
          return disclosure?.allowed === true && disclosure.deniedUnitRefs.length === 0
        },
      }),
    }
  }

  async load(
    input: Readonly<{
      tenant_id: string
      user_id: string | null
      chat_thread_id: string
      cohort: AtomicUnitConsumerCohort
      prompt_budget_chars: number
      query?: string
      defer_injection_receipt?: boolean
      exact_mail_run_id?: string
      subject_refs?: readonly Readonly<{ object_ref_id: string; selection_reason: 'selected_object' | 'current_run' }>[]
      agent_session_id?: string | null
      agent_session_run_id?: string | null
    }>
  ): Promise<AtomicUnitChatKnowledgeLoad> {
    let mailProof: string | null = null
    let brokerRunId: string | null = null
    let originalClaims: readonly AtomicSemanticClaim[] = []
    let chatOrigins: readonly AtomicUnitChatOrigin[] = []
    let contradictionLineage: Array<{ object_ref: string; version: string; source_hash: string }> = []
    let originalRoute: Readonly<AtomicUnitConsumerRouteDecision> | null = null
    let recoveryRef: string | null = null
    const readState: { value: AtomicUnitCanonicalContextSourceRead } = { value: { status: 'not_attempted' } }
    const unavailable = (reason: Extract<AtomicUnitCanonicalContextSourceRead, { status: 'unavailable' }>['reason'],
      code: string, limitation = code) => {
      readState.value = { status: 'unavailable', reason, code }
      return unavailableContext(limitation)
    }
    const injection = await this.injection.buildFromReader({
      tenant_id: input.tenant_id,
      cohort: input.cohort,
      prompt_budget_chars: input.prompt_budget_chars,
      read_context: async (route: Readonly<AtomicUnitConsumerRouteDecision>) => {
        if (!input.user_id) {
          return unavailable('actor_unavailable', ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.subjectUnavailable)
        }
        const threadScope = await this.readThreadScope(input)
        if (!threadScope.allowed) return unavailable('thread_scope_unavailable', ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.subjectUnavailable)
        const subject = threadScope.subject
        const selected = new Map((input.subject_refs ?? []).map(ref => [ref.object_ref_id, ref]))
        const mailScope = input.exact_mail_run_id ? await readExactMailContextScope(this.db, { tenantId: input.tenant_id,
          userId: input.user_id, threadId: input.chat_thread_id, runId: input.exact_mail_run_id }) : null
        mailProof = mailScope?.proof ?? null
        const mailSubjectIds = mailScope?.subject_ids.filter(id => id !== subject?.id && !selected.has(id)) ?? []
        for (const id of mailSubjectIds) selected.set(id, { object_ref_id: id, selection_reason: 'current_run' })
        if (subject) selected.delete(subject.id)
        const refs = [...(subject ? [{ object_ref_id: subject.id, selection_reason: 'active_thread' as const }] : []),
          ...selected.values()].sort((a, b) => a.object_ref_id.localeCompare(b.object_ref_id))
        if (!refs.length) return unavailable('subject_scope_unavailable', ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.subjectUnavailable)
        // The frozen facade accepts50 actual subjects; never invent a thread ref or slice selection.
        if (refs.length > 50) return unavailable('subject_scope_exceeds_bound', 'ATOMIC_CONTEXT_SUBJECT_SCOPE_EXCEEDS_BOUND', 'The selected exact mail sources exceed the canonical subject traversal bound; this knowledge read is unavailable, not complete. Original mail details and their continuations remain available.')
        const anchor = subject?.id ?? refs[0].object_ref_id
        const built = buildChatContextSemanticResolutionRequest({
          tenant_id: input.tenant_id,
          user_id: input.user_id,
          consumer_key: 'canonical-agent-context',
          route,
          route_revision: chatContextRouteRevision('canonical-agent-context', route),
          query: input.query ?? input.chat_thread_id,
          subject_refs: refs.map(ref => ref.object_ref_id),
          selection_reason: 'active_thread',
          working_context: {
            schema: 'sara.working-context.v1',
            items: [],
            omissions: { total_count: 0, reason_codes: [] },
          },
          max_claims: 50,
          max_chars: Math.max(1, Math.min(input.prompt_budget_chars, 100_000)),
        })
        const request = { ...built, current_refs: refs }
        const read = await this.semantic.resolveSemantic({
          request,
          ...(mailScope ? { exact_mail_scope: { sources: mailScope.sources, subject_ids: mailSubjectIds } } : {}),
          agent_session_id: input.agent_session_id ?? null,
          agent_session_run_id: input.agent_session_run_id ?? null,
        })
        brokerRunId = read.broker_run_id
        if (!read.outcome) {
          return unavailable('semantic_read_unavailable',
            read.fallback_reason ?? ATOMIC_UNIT_CHAT_CONTEXT_FALLBACK_REASONS.facadeError)

        }
        const result = read.outcome.result
        originalClaims = result.semantic_claims
        chatOrigins = read.chat_origins ?? []
        contradictionLineage = result.contradictions.flatMap(group => group.assertions.flatMap(assertion =>
          [...assertion.lineage.sources, ...assertion.lineage.evidence_refs].map(ref => ({
            object_ref: ref.object_ref_id, version: ref.source_version, source_hash: ref.source_hash,
          }))))
        originalRoute = route
        recoveryRef = collectionRecoveryRef({
          tenant_id: input.tenant_id,
          user_id: input.user_id,
          chat_thread_id: input.chat_thread_id,
          subject_ref: anchor,
          route,
          read_max_chars: request.bounds.max_chars,
          subject_scope: refs,
          ...(mailScope && input.exact_mail_run_id ? { exact_mail_run_id: input.exact_mail_run_id } : {}),
        })
        const context = semanticResultToCanonicalAgentContext(result, recoveryRef)
        readState.value = context.coverage.status === 'unavailable'
          ? { status: 'unavailable', reason: 'semantic_context_unavailable', code: 'ATOMIC_CONTEXT_READ_UNAVAILABLE' }
          : { status: 'available' }
        return subject ? context : { ...context, coverage: { ...context.coverage, status: 'partial',
          limitations: [...context.coverage.limitations, 'The active chat thread has no registered object reference yet; only the explicitly selected subject scope was read.'] } }
      },
    })
    return this.completeInjection({
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      chat_thread_id: input.chat_thread_id,
      cohort: input.cohort,
      prompt_budget_chars: input.prompt_budget_chars,
      ...(input.exact_mail_run_id ? { exact_mail_run_id: input.exact_mail_run_id } : {}),
      agent_session_id: input.agent_session_id ?? null,
      agent_session_run_id: input.agent_session_run_id ?? null,
      defer_injection_receipt: input.defer_injection_receipt === true,
      require_delivered_items: false,
      recovery_ref: recoveryRef,
      injection,
      broker_run_id: brokerRunId,
      chat_origins: chatOrigins,
      original_claims: originalClaims,
      contradiction_lineage: contradictionLineage,
      original_route: originalRoute,
      mail_proof: mailProof,
      source_read: readState.value,
    })
  }

  /** Best-effort: attach the injection's Broker run to the agent run once that row exists. */
  async attachAgentSessionRun(
    input: Readonly<{
      tenant_id: string
      broker_run_id: string
      agent_session_id: string | null
      agent_session_run_id: string
    }>
  ): Promise<void> {
    await this.semantic.attachAgentSessionRun(input)
  }
}
