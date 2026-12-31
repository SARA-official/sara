import { createHash } from 'node:crypto'

import type { Kysely } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import { ClaimSource, ContextTier, ContextType, type ContextClaim } from '../chat/types'
import type { AtomicContextReader, AtomicContextResponse } from './AtomicContextService'
import type {
  AtomicUnitChatContextReader,
  AtomicUnitChatContextReadResult,
  AtomicUnitChatContextRequest,
  AtomicUnitChatContextShadowMetric,
  AtomicUnitChatContextShadowMetricStore,
} from './AtomicUnitChatContextDualReadService'

const requestSchema = z
  .object({
    tenant_id: z.string().uuid(),
    user_id: z.string().uuid(),
    context_id: z.string().uuid(),
    context_type: z.nativeEnum(ContextType),
  })
  .passthrough()

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function chatContextSnapshot(
  request: AtomicUnitChatContextRequest,
  response: AtomicContextResponse | null
) {
  const assertions = response
    ? [
        ...response.units.map((entry) => entry.assertion),
        ...response.contradictions.flatMap((group) => group.assertions),
      ]
    : []
  const visibleLineage = assertions
    .flatMap((assertion) =>
      assertion.lineage.sources.map((source) => ({
        address_hash: source.address_hash,
        visibility_scope: source.visibility_scope,
      }))
    )
    .sort((left, right) =>
      `${left.address_hash}:${left.visibility_scope}`.localeCompare(
        `${right.address_hash}:${right.visibility_scope}`
      )
    )
  return {
    unit_set_hash:
      response?.unit_set_hash ??
      hash({ empty_atomic_context: [request.context_type, request.context_id] }),
    prepared_generation_ref:
      response?.prepared_generation.generation_ref ?? hash({ prepared_generation: 'missing' }),
    visibility_policy_hash: hash({
      request_visibility_scope_hash: request.visibility_scope_hash,
      visible_lineage: visibleLineage,
    }),
  }
}

function rendered(value: unknown): string {
  const encoded = JSON.stringify(value)
  return (encoded ?? 'null').slice(0, 2_000)
}

export function objectTypes(contextType: ContextType): string[] {
  if (contextType === ContextType.PERSON) return ['contact', 'person']
  if (contextType === ContextType.PROJECT) return ['project', 'initiative']
  return [contextType]
}

function assertionClaim(
  request: AtomicUnitChatContextRequest,
  response: AtomicContextResponse,
  assertion: AtomicContextResponse['units'][number]['assertion'],
  contradiction: boolean
): ContextClaim {
  return {
    id: `atomic_unit:${assertion.unit_id}`,
    relevance: 1,
    source: ClaimSource.RAG,
    tier: ContextTier.TIER_3,
    entity_ref: { type: request.context_type, id: request.context_id },
    text: rendered(assertion.value),
    metadata: {
      label_key: assertion.label_key,
      semantic_fingerprint: assertion.lineage.semantic_fingerprint,
      source_lineage_hashes: assertion.lineage.sources.map((source) => source.address_hash),
      coverage_hash: hash(response.coverage),
      contradiction,
      policy_visible: true,
      instruction_authority: false,
      coverage_status: response.coverage.status,
      omitted_count: response.omitted_count,
    },
  }
}

export class KyselyAtomicUnitChatContextReader implements AtomicUnitChatContextReader {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly context: AtomicContextReader
  ) {}

  async read(
    input: Readonly<AtomicUnitChatContextRequest>
  ): Promise<AtomicUnitChatContextReadResult> {
    const parsed = requestSchema.parse(input)
    const subject = await this.db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', parsed.tenant_id)
      .where('object_type', 'in', objectTypes(parsed.context_type))
      .where('object_id', '=', parsed.context_id)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .executeTakeFirst()
    if (!subject) return { claims: [], snapshot: chatContextSnapshot(input, null) }
    const response = await this.context.read({
      tenant_id: parsed.tenant_id,
      user_id: parsed.user_id,
      object_ref_id: subject.id,
      limit: input.max_items,
    })
    if (!response) return { claims: [], snapshot: chatContextSnapshot(input, null) }
    const current = response.units.map((entry) =>
      assertionClaim(input, response, entry.assertion, false)
    )
    const contradictions = response.contradictions.flatMap((group) =>
      group.assertions.map((assertion) => assertionClaim(input, response, assertion, true))
    )
    return {
      claims: [...current, ...contradictions].slice(0, input.max_items),
      snapshot: chatContextSnapshot(input, response),
    }
  }
}

export interface AtomicUnitTelemetryLogger {
  info(fields: Readonly<Record<string, unknown>>, message: string): void
}

export class AtomicUnitShadowMetricLogger implements AtomicUnitChatContextShadowMetricStore {
  constructor(private readonly logger: AtomicUnitTelemetryLogger) {}

  async persist(metric: Readonly<AtomicUnitChatContextShadowMetric>): Promise<void> {
    this.logger.info(
      { event: 'atomic_unit_chat_shadow_diff', ...metric },
      'Atomic Unit shadow diff'
    )
  }
}

