/**
 * Chat Context Resolver
 *
 * Main orchestration service for resolving chat context.
 * Implements tiered context loading with caching, intent detection,
 * and token budgeting.
 *
 * Flow:
 * 1. Detect intent from message
 * 2. Check cache
 * 3. Load entity details (Tier 1)
 * 4. Load snapshot if available
 * 5. Load relations/interactions (Tier 2)
 * 6. Load RAG knowledge (Tier 3)
 * 7. Convert to claims
 * 8. Rank and apply budget
 * 9. Cache result
 * 10. Return bundle
 */

import { getDatabase } from '../../config/database'
import { createHash, randomUUID } from 'node:crypto'
import { contextIntentService } from './ContextIntentService'
import {
  contextCache,
  type AtomicContextCacheKey,
  type ContextCacheClient,
  type LegacyContextCacheKey,
} from './ContextCache'
import { contextBudget } from './ContextBudget'
import { getKnowledgeRetrievalService } from '../KnowledgeRetrievalService'
import {
  atomicUnitChatVisibilityScopeHash,
  type AtomicUnitChatContextSnapshot,
  type AtomicUnitChatContextRequest,
} from '../atomic-units/AtomicUnitChatContextDualReadService'
import {
  atomicUnitChatContextLegacyReadForbidden,
  workingContextFromHistory,
  type AtomicUnitChatContextSemanticResolution,
  type AtomicUnitChatContextWorkingContext,
} from '../atomic-units/AtomicUnitChatContextSemanticSource'
import {
  atomicUnitConsumerRouteFenceMatches,
  type AtomicUnitConsumerRouteDecision,
} from '../atomic-units/AtomicUnitConsumerRoutingService'
import { getAtomicUnitProductionRuntime } from '../atomic-units/AtomicUnitProductionRuntime'
import {
  ContextType,
  ContextMode,
  ContextIntent,
  ContextTier,
  ClaimSource,
  ContextClaim,
  ResolvedContextBundle,
  ContextResolutionRequest,
  ContextResolutionOptions,
  ContactSnapshot,
} from './types'

function contextCacheHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/**
 * A knowledge record written by the Atomic-Units compatibility writer carries
 * `metadata_json.projection_origin === 'atomic_units'`, `included_unit_ids: string[]` and
 * `omissions: { count, reasons, continuation_ref }`. Legacy records carry none of these keys.
 */
export interface ChatKnowledgeUnitDisclosure {
  units: number
  omitted: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads that disclosure exactly as `apps/web/src/lib/knowledge/unit-generated-disclosure.ts` reads
 * it for the two Knowledge panels, so chat and the panels never disagree about one record.
 *
 * Returns `null` for a legacy record — no metadata object, or `projection_origin` absent or set to
 * anything other than `'atomic_units'`. A record with nothing to disclose discloses nothing.
 */
export function readChatKnowledgeUnitDisclosure(
  metadata: unknown
): ChatKnowledgeUnitDisclosure | null {
  if (!isPlainObject(metadata)) return null
  if (metadata.projection_origin !== 'atomic_units') return null

  const includedUnitIds = metadata.included_unit_ids
  const units = Array.isArray(includedUnitIds) ? includedUnitIds.length : 0

  const omissions = metadata.omissions
  const omitted =
    isPlainObject(omissions) && typeof omissions.count === 'number' ? omissions.count : 0

  return { units, omitted }
}

/**
 * SARA reads `claim.text` and nothing else of a tier-3 claim's content: `AIService`'s system-prompt
 * builder renders one `[relevance] ${claim.text}` line per tier-3 claim and, beside it, only
 * `claim.metadata.source`. A disclosure parked on `claim.metadata` would therefore never reach the
 * model, so this one goes into the rendered text.
 *
 * This disclosure must stay in the rendered text so the model receives it with the claim.
 */
export function discloseUnitGeneratedClaimText(text: string, metadata: unknown): string {
  const disclosure = readChatKnowledgeUnitDisclosure(metadata)
  if (!disclosure) return text

  const units = `${disclosure.units} atomic unit${disclosure.units === 1 ? '' : 's'}`
  const omitted = disclosure.omitted === 0 ? 'none left out' : `${disclosure.omitted} left out`
  const prefix = `(Generated from ${units}; ${omitted}.)`

  return text ? `${prefix} ${text}` : prefix
}

function legacyContextCacheKey(input: {
  tenantId: string
  contextType: ContextType
  contextId: string | null
  mode: ContextMode
}): LegacyContextCacheKey {
  return {
    kind: 'legacy',
    tenant_id: input.tenantId,
    context_type: input.contextType,
    context_id: input.contextId,
    mode: input.mode,
  }
}

function atomicContextCacheKey(input: {
  request: AtomicUnitChatContextRequest
  mode: ContextMode
  cohort: 'control' | 'canary'
  route: Readonly<AtomicUnitConsumerRouteDecision>
  snapshot: Readonly<AtomicUnitChatContextSnapshot>
  working_context: AtomicUnitChatContextWorkingContext
}): AtomicContextCacheKey {
  const { request, route, snapshot } = input
  return {
    kind: 'atomic',
    tenant_id: request.tenant_id,
    user_id: request.user_id,
    context_type: request.context_type,
    context_id: request.context_id,
    mode: input.mode,
    visibility_scope_hash: request.visibility_scope_hash,
    visibility_policy_hash: snapshot.visibility_policy_hash,
    cohort: input.cohort,
    request_hash: contextCacheHash({
      query: request.query,
      as_of: request.as_of,
      max_items: request.max_items,
      max_tokens: request.max_tokens,
      // A hit replays `atomic.working_context`, so the key must carry the history it was built from.
      working_context: input.working_context.items.map((item) => [
        item.runtime_ref,
        item.observed_at,
        item.content,
      ]),
    }),
    unit_set_hash: snapshot.unit_set_hash,
    prepared_generation_ref: snapshot.prepared_generation_ref,
    route: {
      ...route.cell,
      primary_read: route.primary_read,
      shadow_read_enabled: route.shadow_read_enabled,
      fallback_allowed: route.fallback_allowed,
      rollout_stage: route.rollout.stage,
      rollout_state: route.rollout.state,
      rollout_decision_id: route.rollout.decision_id,
      rollout_decision_revision: route.rollout.decision_revision,
      consumer_read_enabled: route.rollout.consumer_read_enabled,
      emergency_disabled: route.rollout.emergency_disabled,
    },
  }
}

/**
 * Chat Context Resolver
 *
 * Single entry point for all chat context resolution.
 */
/**
 * The tier-3 Atomic slot (AU5 C11): one Broker-owned semantic resolution per request. Production
 * wires `AtomicUnitChatContextSemanticSource`; tests may pass any structural equivalent.
 */
export interface ChatContextAtomicTier3Source {
  resolveRoute(
    tenantId: string,
    cohort: 'control' | 'canary'
  ): Promise<Readonly<AtomicUnitConsumerRouteDecision> | null>
  resolve(
    input: Readonly<{
      request: AtomicUnitChatContextRequest
      cohort: 'control' | 'canary'
      working_context: AtomicUnitChatContextWorkingContext
      legacy_read: (request: Readonly<AtomicUnitChatContextRequest>) => Promise<ContextClaim[]>
      route?: Readonly<AtomicUnitConsumerRouteDecision> | null
      agent_session_id?: string | null
      agent_session_run_id?: string | null
    }>
  ): Promise<AtomicUnitChatContextSemanticResolution>
}

export class ChatContextResolver {
  constructor(
    private readonly atomicTier3?: ChatContextAtomicTier3Source,
    private readonly cache: ContextCacheClient = contextCache
  ) {}

  /**
   * Resolve context for chat request
   *
   * @param request - Context resolution request
   * @param options - Resolution options
   * @returns Resolved context bundle
   */
  async resolve(
    request: ContextResolutionRequest,
    options: ContextResolutionOptions = {}
  ): Promise<ResolvedContextBundle> {
    const startTime = Date.now()
    const { tenant_id, context_type, context_id, mode = ContextMode.STANDARD, message } = request
    const cohort = options.atomic_unit_cohort ?? 'control'
    const asOf = options.as_of?.toISOString() ?? new Date(startTime).toISOString()
    const legacyCacheKey = legacyContextCacheKey({
      tenantId: tenant_id,
      contextType: context_type,
      contextId: context_id || null,
      mode,
    })

    console.log(
      `[ChatContextResolver] Resolving context: ${context_type}:${context_id || 'none'} (${mode})`
    )

    // Detect intent
    const intentResult = message
      ? contextIntentService.detectIntent(message, context_type, mode)
      : { intent: ContextIntent.BASIC, tier: ContextTier.TIER_1, confidence: 0.5, keywords: [] }

    // Override tier if mode is extended/minimal
    let tier = intentResult.tier
    if (mode === ContextMode.EXTENDED) {
      tier = ContextTier.TIER_3
    } else if (mode === ContextMode.MINIMAL) {
      tier = ContextTier.TIER_1
    }

    console.log(
      `[ChatContextResolver] Intent: ${intentResult.intent} (tier ${tier}, confidence: ${intentResult.confidence})`
    )

    const tier3Requested =
      tier >= ContextTier.TIER_3 && Boolean(context_id) && options.include_rag !== false
    const initialRoute =
      tier3Requested && this.atomicTier3
        ? await this.atomicTier3.resolveRoute(tenant_id, cohort)
        : null
    const atomicIntegrated = Boolean(
      initialRoute && (initialRoute.primary_read === 'atomic' || initialRoute.shadow_read_enabled)
    )

    // The exact legacy namespace remains unchanged by Atomic rollout state.
    if (!options.force_refresh && !atomicIntegrated) {
      const cached = await this.cache.get(legacyCacheKey)
      if (cached) {
        console.log(`[ChatContextResolver] Legacy cache hit (${Date.now() - startTime}ms)`)
        return cached
      }
    }

    let tier3Result: AtomicUnitChatContextSemanticResolution | null = null
    let atomicCacheKey: AtomicContextCacheKey | null = null
    if (atomicIntegrated && context_id && this.atomicTier3) {
      const atomicRequest: AtomicUnitChatContextRequest = {
        request_id: randomUUID(),
        tenant_id,
        user_id: request.user_id ?? null,
        context_type,
        context_id,
        query: message?.trim() || context_id,
        as_of: asOf,
        visibility_scope_hash: atomicUnitChatVisibilityScopeHash({
          tenantId: tenant_id,
          userId: request.user_id ?? null,
          contextType: context_type,
          contextId: context_id,
        }),
        max_items: 100,
        max_tokens: Math.max(Math.trunc(options.max_tokens ?? 800), 1),
      }
      // Working Context (design doc 6.5): recent messages travel beside the read, never as
      // claims. They come back on `bundle.atomic.working_context`.
      const workingContext = workingContextFromHistory(
        request.conversation_history,
        `chat:${context_type}:${context_id}`
      )
      tier3Result = await this.atomicTier3.resolve({
        request: atomicRequest,
        cohort,
        route: initialRoute,
        working_context: workingContext,
        legacy_read: () =>
          this.loadLegacyTier3Claims(tenant_id, request.user_id, context_type, context_id, message),
      })
      if (
        tier3Result.route &&
        tier3Result.atomic_snapshot &&
        (tier3Result.route.primary_read === 'atomic' || tier3Result.route.shadow_read_enabled)
      ) {
        atomicCacheKey = atomicContextCacheKey({
          request: atomicRequest,
          mode,
          cohort,
          route: tier3Result.route,
          snapshot: tier3Result.atomic_snapshot,
          working_context: workingContext,
        })
        const cached = options.force_refresh ? null : await this.cache.get(atomicCacheKey)
        const currentRoute = await this.atomicTier3.resolveRoute(tenant_id, cohort)
        if (
          !currentRoute ||
          !atomicUnitConsumerRouteFenceMatches(tier3Result.route, currentRoute)
        ) {
          // D7: the stale recheck reads legacy only where the current route allows a fallback.
          const legacyForbidden = atomicUnitChatContextLegacyReadForbidden(currentRoute)
          tier3Result = {
            primary: legacyForbidden ? 'atomic' : 'legacy',
            claims: legacyForbidden
              ? []
              : await this.loadLegacyTier3Claims(
                  tenant_id,
                  request.user_id,
                  context_type,
                  context_id,
                  message
                ),
            shadow_executed: false,
            atomic_error: 'ATOMIC_ROLLOUT_STALE',
            metric_error: null,
            fallback_reason: 'ATOMIC_ROLLOUT_STALE',
            rollout_cell_id: currentRoute?.cell.cell_id ?? tier3Result.route.cell.cell_id,
            rollout_stage: currentRoute?.rollout.stage ?? 'unavailable',
            rollout_decision_revision: currentRoute?.rollout.decision_revision ?? null,
            route: currentRoute,
            atomic_snapshot: null,
            atomic: {
              status: legacyForbidden ? 'unavailable' : 'fallback',
              fallback_reason: 'ATOMIC_ROLLOUT_STALE',
              coverage: null,
              omissions: [],
              continuations: {},
              working_context: tier3Result.atomic?.working_context ?? [],
              trace_ref: null,
              broker_run_id: tier3Result.atomic?.broker_run_id ?? null,
            },
          }
          atomicCacheKey = null
        } else if (cached) {
          console.log(`[ChatContextResolver] Atomic cache hit (${Date.now() - startTime}ms)`)
          return cached
        }
      } else if (!options.force_refresh && !tier3Result.route) {
        const cached = await this.cache.get(legacyCacheKey)
        if (cached) {
          console.log(
            `[ChatContextResolver] Legacy fallback cache hit (${Date.now() - startTime}ms)`
          )
          return cached
        }
      } else if (
        !options.force_refresh &&
        tier3Result.route &&
        tier3Result.route.primary_read === 'legacy' &&
        !tier3Result.route.shadow_read_enabled
      ) {
        const cached = await this.cache.get(legacyCacheKey)
        if (cached) {
          console.log(
            `[ChatContextResolver] Legacy rollback cache hit (${Date.now() - startTime}ms)`
          )
          return cached
        }
      }
    }

    // Load claims from various sources
    const claims: ContextClaim[] = []
    let snapshotUsed = false
    let ragUsed = false

    // Tier 1: Entity details
    const tier1Claims = await this.loadTier1Claims(tenant_id, context_type, context_id)
    claims.push(...tier1Claims)

    // Tier 2: Snapshot, relations, interactions
    if (tier >= ContextTier.TIER_2 && context_id) {
      const tier2Claims = await this.loadTier2Claims(tenant_id, context_type, context_id)
      claims.push(...tier2Claims)
      snapshotUsed = tier2Claims.some((c) => c.source === ClaimSource.SNAPSHOT)
    }

    // Tier 3: RAG knowledge
    if (tier3Requested && context_id) {
      const tier3Claims = tier3Result
        ? [...tier3Result.claims]
        : await this.loadLegacyTier3Claims(
            tenant_id,
            request.user_id,
            context_type,
            context_id,
            message
          )
      claims.push(...tier3Claims)
      ragUsed = tier3Claims.length > 0
    }

    // Apply token budget
    const atomicPageClaims = tier3Result?.primary === 'atomic' ? [...tier3Result.claims] : []
    const hasAtomicPartialDisclosure =
      tier3Result?.primary === 'atomic' &&
      (tier3Result.atomic?.status === 'partial' ||
        Object.values(tier3Result.atomic?.continuations ?? {}).some(Boolean))
    if (hasAtomicPartialDisclosure && atomicPageClaims.length > 0) {
      const firstClaim = atomicPageClaims[0]!
      atomicPageClaims[0] = {
        ...firstClaim,
        text:
          'Atomic Context is incomplete; treat these claims as partial and tell the user the view is incomplete.\n' +
          firstClaim.text,
      }
    }
    const atomicClaimIds = new Set(atomicPageClaims.map((claim) => claim.id))
    const budgetClaims = claims.filter((claim) => !atomicClaimIds.has(claim.id))
    const budgetResult = contextBudget.applyBudget(budgetClaims, tier)
    const finalClaims = [...budgetResult.claims, ...atomicPageClaims].sort(
      (a, b) => b.relevance - a.relevance || a.tier - b.tier
    )

    // Create bundle
    const bundle: ResolvedContextBundle = {
      context_type,
      context_id: context_id || null,
      intent: intentResult.intent,
      tier,
      claims: finalClaims,
      token_count: finalClaims.reduce(
        (total, claim) => total + contextBudget.estimateTokens(claim.text),
        0
      ),
      metadata: {
        resolved_at: new Date(),
        cache_hit: false,
        snapshot_used: snapshotUsed,
        rag_used: ragUsed,
      },
      atomic: tier3Result?.atomic ?? null,
    }

    const finalRouteIsAtomicIntegrated = Boolean(
      tier3Result?.route &&
      (tier3Result.route.primary_read === 'atomic' || tier3Result.route.shadow_read_enabled)
    )
    const cacheKey =
      atomicCacheKey ?? (!atomicIntegrated || !finalRouteIsAtomicIntegrated ? legacyCacheKey : null)
    if (cacheKey) await this.cache.set(cacheKey, bundle)

    const duration = Date.now() - startTime
    console.log(
      `[ChatContextResolver] Resolved ${budgetResult.claims.length} claims (${budgetResult.token_count} tokens, ${duration}ms)`
    )

    return bundle
  }

  /**
   * Load Tier 1 claims (entity details)
   *
   * @param tenantId - Tenant ID
   * @param contextType - Context type
   * @param contextId - Context ID
   * @returns Tier 1 claims
   */
  private async loadTier1Claims(
    tenantId: string,
    contextType: ContextType,
    contextId: string | undefined
  ): Promise<ContextClaim[]> {
    const claims: ContextClaim[] = []

    if (!contextId) {
      return claims
    }

    try {
      const db = getDatabase()

      switch (contextType) {
        case ContextType.PERSON: {
          const person = await db
            .selectFrom('contact')
            .selectAll()
            .where('id', '=', contextId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst()

          if (person) {
            claims.push({
              id: `person:${person.id}:basic`,
              relevance: 1.0,
              source: ClaimSource.DATABASE,
              tier: ContextTier.TIER_1,
              entity_ref: { type: ContextType.PERSON, id: person.id },
              text: this.formatContactBasic(person),
              metadata: { contact_id: person.id },
            })
          }
          break
        }

        case ContextType.COMPANY: {
          const company = await db
            .selectFrom('company')
            .selectAll()
            .where('id', '=', contextId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst()

          if (company) {
            claims.push({
              id: `company:${company.id}:basic`,
              relevance: 1.0,
              source: ClaimSource.DATABASE,
              tier: ContextTier.TIER_1,
              entity_ref: { type: ContextType.COMPANY, id: company.id },
              text: this.formatCompanyBasic(company),
              metadata: { company_id: company.id },
            })
          }
          break
        }

        case ContextType.PROJECT: {
          const project = await db
            .selectFrom('project')
            .selectAll()
            .where('id', '=', contextId)
            .where('tenant_id', '=', tenantId)
            .executeTakeFirst()

          if (project) {
            claims.push({
              id: `project:${project.id}:basic`,
              relevance: 1.0,
              source: ClaimSource.DATABASE,
              tier: ContextTier.TIER_1,
              entity_ref: { type: ContextType.PROJECT, id: project.id },
              text: this.formatProjectBasic(project),
              metadata: { project_id: project.id },
            })
          }
          break
        }
      }
    } catch (error) {
      console.error('[ChatContextResolver] Error loading Tier 1 claims:', error)
    }

    return claims
  }

  /**
   * Load Tier 2 claims (snapshot, relations, interactions)
   *
   * @param tenantId - Tenant ID
   * @param contextType - Context type
   * @param contextId - Context ID
   * @returns Tier 2 claims
   */
  private async loadTier2Claims(
    tenantId: string,
    contextType: ContextType,
    contextId: string
  ): Promise<ContextClaim[]> {
    const claims: ContextClaim[] = []

    try {
      const db = getDatabase()

      // Load snapshot
      if (contextType === ContextType.PERSON) {
        const snapshot = await db
          .selectFrom('contact_snapshot')
          .selectAll()
          .where('contact_id', '=', contextId)
          .where('tenant_id', '=', tenantId)
          .orderBy('created_at', 'desc')
          .limit(1)
          .executeTakeFirst()

        if (snapshot) {
          claims.push({
            id: `person:${contextId}:snapshot`,
            relevance: 0.95,
            source: ClaimSource.SNAPSHOT,
            tier: ContextTier.TIER_2,
            entity_ref: { type: ContextType.PERSON, id: contextId },
            text: this.formatContactSnapshot(snapshot),
            metadata: { snapshot_id: snapshot.id, version: snapshot.version },
          })
        }

        // Load relations
        const relations = await db
          .selectFrom('contact_relation')
          .selectAll()
          .where('contact_id', '=', contextId)
          .orderBy('weight', 'desc')
          .limit(5)
          .execute()

        for (const relation of relations) {
          claims.push({
            id: `relation:${relation.id}`,
            relevance: relation.weight,
            source: ClaimSource.DATABASE,
            tier: ContextTier.TIER_2,
            entity_ref: { type: ContextType.PERSON, id: contextId },
            text: this.formatRelation(relation),
            metadata: { relation_id: relation.id, related_contact_id: relation.related_contact_id },
          })
        }

        // Load recent interactions
        const interactions = await db
          .selectFrom('interaction')
          .selectAll()
          .where('contact_id', '=', contextId)
          .orderBy('timestamp', 'desc')
          .limit(5)
          .execute()

        for (const interaction of interactions) {
          claims.push({
            id: `interaction:${interaction.id}`,
            relevance: 0.7,
            source: ClaimSource.DATABASE,
            tier: ContextTier.TIER_2,
            entity_ref: { type: ContextType.PERSON, id: contextId },
            text: this.formatInteraction(interaction),
            metadata: { interaction_id: interaction.id, channel: interaction.channel },
          })
        }
      }
    } catch (error) {
      console.error('[ChatContextResolver] Error loading Tier 2 claims:', error)
    }

    return claims
  }

  private async loadLegacyTier3Claims(
    tenantId: string,
    userId: string | undefined,
    contextType: ContextType,
    contextId: string,
    message?: string
  ): Promise<ContextClaim[]> {
    const claims: ContextClaim[] = []

    try {
      // Use semantic search if message is provided
      if (message && message.trim().length > 0) {
        console.log(
          `[ChatContextResolver] Using vector search for: "${message.substring(0, 50)}..."`
        )

        // Map context type to knowledge scope
        const scopeMap: Record<ContextType, 'global' | 'contact' | 'project' | 'interaction'> = {
          [ContextType.NONE]: 'global',
          [ContextType.INBOX]: 'global',
          [ContextType.PERSON]: 'contact',
          [ContextType.COMPANY]: 'global',
          [ContextType.PROJECT]: 'project',
          [ContextType.TASK]: 'project',
        }

        const scope = scopeMap[contextType]

        const retrieval = await getKnowledgeRetrievalService().retrieve({
          tenantId,
          userId: userId || null,
          query: message,
          entityFilters:
            scope !== 'global' ? [{ entityType: scope, entityId: contextId }] : undefined,
          maxResults: 5,
          consumerType: 'chat',
          consumerId: contextId,
        })

        console.log(
          `[ChatContextResolver] Knowledge retrieval found ${retrieval.results.length} results`
        )

        claims.push({ id: 'knowledge:retrieval_coverage', relevance: 1,
          source: ClaimSource.RAG, tier: ContextTier.TIER_3,
          entity_ref: { type: contextType, id: contextId },
          text: `Knowledge retrieval coverage: ${JSON.stringify(retrieval.coverage)}`,
          metadata: { retrieval_coverage: retrieval.coverage } })
        // Convert search results to claims
        for (const result of retrieval.results) {
          claims.push({
            id: `knowledge:${result.knowledgeRecordId}`,
            relevance: result.fusedScore,
            source: ClaimSource.RAG,
            tier: ContextTier.TIER_3,
            entity_ref: { type: contextType, id: contextId },
            text: discloseUnitGeneratedClaimText(
              result.summaryLong || result.summaryShort || result.title || '',
              result.metadata
            ),
            metadata: {
              knowledge_record_id: result.knowledgeRecordId,
              source: result.source,
              similarity: result.fusedScore,
              record_type: result.recordType,
            },
          })
        }
      } else {
        const service = getKnowledgeRetrievalService()
        const fallbackEntityType =
          contextType === ContextType.PERSON
            ? 'contact'
            : contextType === ContextType.PROJECT || contextType === ContextType.TASK
              ? 'project'
              : 'global'
        const retrieval = await service.retrieve({
          tenantId,
          userId: userId || null,
          query: contextId,
          entityFilters:
            fallbackEntityType === 'global'
              ? undefined
              : [{ entityType: fallbackEntityType, entityId: contextId }],
          maxResults: 5,
          consumerType: 'chat',
          consumerId: contextId,
        })

        claims.push({ id: 'knowledge:retrieval_coverage', relevance: 1,
          source: ClaimSource.RAG, tier: ContextTier.TIER_3,
          entity_ref: { type: contextType, id: contextId },
          text: `Knowledge retrieval coverage: ${JSON.stringify(retrieval.coverage)}`,
          metadata: { retrieval_coverage: retrieval.coverage } })
        for (const fragment of retrieval.results) {
          claims.push({
            id: `knowledge:${fragment.knowledgeRecordId}`,
            relevance: fragment.importanceScore ?? fragment.fusedScore,
            source: ClaimSource.RAG,
            tier: ContextTier.TIER_3,
            entity_ref: { type: contextType, id: contextId },
            text: discloseUnitGeneratedClaimText(
              fragment.summaryLong || fragment.summaryShort || fragment.title || '',
              fragment.metadata
            ),
            metadata: {
              knowledge_record_id: fragment.knowledgeRecordId,
              source: fragment.source,
              record_type: fragment.recordType,
            },
          })
        }
      }
    } catch (error) {
      console.error('[ChatContextResolver] Error loading Tier 3 claims:', error)
      // Don't throw - return empty claims array to avoid breaking the flow
    }

    return claims
  }

  /**
   * Format person basic info
   */
  private formatContactBasic(person: any): string {
    const parts: string[] = []
    parts.push(`Name: ${person.first_name} ${person.last_name}`)
    if (person.email) parts.push(`Email: ${person.email}`)
    if (person.phone) parts.push(`Phone: ${person.phone}`)
    if (person.company) parts.push(`Company: ${person.company}`)
    if (person.title) parts.push(`Title: ${person.title}`)
    return parts.join(', ')
  }

  /**
   * Format company basic info
   */
  private formatCompanyBasic(company: any): string {
    const parts: string[] = []
    parts.push(`Company: ${company.name}`)
    if (company.website) parts.push(`Website: ${company.website}`)
    if (company.industry) parts.push(`Industry: ${company.industry}`)
    return parts.join(', ')
  }

  /**
   * Format project basic info
   */
  private formatProjectBasic(project: any): string {
    const parts: string[] = []
    parts.push(`Project: ${project.name}`)
    if (project.description) parts.push(`Description: ${project.description}`)
    if (project.status) parts.push(`Status: ${project.status}`)
    return parts.join(', ')
  }

  /**
   * Format person snapshot
   */
  private formatContactSnapshot(snapshot: ContactSnapshot): string {
    const parts: string[] = []
    if (snapshot.summary) parts.push(`Summary: ${snapshot.summary}`)
    if (snapshot.next_action) parts.push(`Next Action: ${snapshot.next_action}`)
    if (snapshot.confidence) parts.push(`Confidence: ${Math.round(snapshot.confidence * 100)}%`)
    return parts.join('. ')
  }

  /**
   * Format relation
   */
  private formatRelation(relation: any): string {
    return `Related to ${relation.related_contact_id} (${relation.type}, weight: ${relation.weight})`
  }

  /**
   * Format interaction
   */
  private formatInteraction(interaction: any): string {
    const date = new Date(interaction.timestamp).toLocaleDateString()
    const interactionLabel = `${interaction.channel}/${interaction.direction}`
    return `${interactionLabel} on ${date}: ${interaction.content || 'No content'}`
  }
}

// Export singleton instance
export const chatContextResolver = new ChatContextResolver(
  getAtomicUnitProductionRuntime(undefined, undefined, { ignoreHistoryWindow: true }).chatContextSemantic
)
