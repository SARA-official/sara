import { sql, type Kysely } from 'kysely'
import { openObjectReference } from '../../db/repositories/privateCalendarEvents'
import { chatFileAccessPredicate } from '../../db/repositories/asset'
import { preparedObjectMailboxAccessPredicate, type PreparedObjectMailboxAccess } from '../prepared-metadata/PreparedObjectReadService'
import { proposalChatReadable, proposalSourceAccess } from '../ProposalAccess'
import { getDatabase, type Database } from '../../config/database'
import type { IdentityResolutionTier } from './MemoryFirewallService'

export interface IdentityStructuredSignal {
  key: string
  value: string
  weight?: number
}

export interface ObjectIdentityResolveInput {
  tenantId: string
  objectType: string
  mailboxAccess?: PreparedObjectMailboxAccess & { sharedThreadMailAccessDisabled?: boolean }
  sourceProvider?: string | null
  sourceExternalId?: string | null
  structuredSignals?: IdentityStructuredSignal[]
  contextualCandidateRefs?: string[]
  limit?: number
}

export interface ObjectIdentityMatch {
  object_ref_id: string
  object_type: string
  object_id: string
  tier: IdentityResolutionTier
  score: number
  deterministic_key: string | null
  evidence_refs: string[]
  conflict_flags: string[]
}

function normalize(value: string): string {
  return value.trim().toLocaleLowerCase('en-US').replace(/\s+/g, ' ')
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)]
}

// Internal contact attribution has no reader. The model-facing resolver always supplies its run scope.
function identityVisible(alias: 'object_ref' | 'object', input: ObjectIdentityResolveInput) {
  const access = input.mailboxAccess
  if (!access) return sql<boolean>`TRUE`
  const refs = {
    tenantId: `${alias}.tenant_id`, objectType: `${alias}.object_type`, objectId: `${alias}.object_id`,
    objectRefId: `${alias}.id`, sourceProvider: `${alias}.source_provider`,
  }
  const actor = access.mailboxOwnerUserId
  const tenant = sql.ref(refs.tenantId)
  const id = sql.ref(refs.objectId)
  const readable = preparedObjectMailboxAccessPredicate(refs, access)
  switch (input.objectType) {
    case 'calendar_event':
      return sql<boolean>`${readable} AND ${openObjectReference(refs)}`
    case 'chat_message':
    case 'chat_thread':
      return sql<boolean>`${readable} AND ${proposalChatReadable(tenant, sql.ref(refs.objectType), id, actor)}`
    case 'asset':
    case 'asset_version': {
      const file = input.objectType === 'asset' ? id : sql`(SELECT asset_id FROM asset_versions
        WHERE id = ${id} AND deleted_at IS NULL)`
      return sql<boolean>`${readable} AND EXISTS (SELECT 1 FROM assets file
        WHERE file.tenant_id = ${tenant} AND file.id = ${file} AND file.deleted_at IS NULL
          AND NOT file.no_ai_usage AND (file.work_capture_id IS NULL OR file.owner_id = ${actor}::uuid)
          AND ${chatFileAccessPredicate('file', input.tenantId, actor)})`
    }
    case 'agent_todo':
      return sql<boolean>`${readable} AND EXISTS (SELECT 1 FROM agent_todos todo JOIN agent_runs run ON run.id = todo.run_id
        WHERE todo.id = ${id} AND run.tenant_id = ${tenant} AND run.created_by = ${actor}::uuid)`
    case 'ai_proposal':
      return sql<boolean>`${readable} AND EXISTS (SELECT 1 FROM ai_proposal WHERE ai_proposal.id = ${id}
        AND ai_proposal.tenant_id = ${tenant} AND ${proposalSourceAccess(actor, { sharedChat: access.sharedThreadMailAccessDisabled })})`
    default:
      return readable
  }
}

export class ObjectIdentityResolverService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async resolve(input: ObjectIdentityResolveInput): Promise<{
    schema: 'sara.object-identity-resolution.v1'
    matches: ObjectIdentityMatch[]
    ambiguous: boolean
    coverage: {
      deterministic_checked: boolean
      structured_signal_count: number
      contextual_candidate_count: number
    }
  }> {
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100)
    const deterministic = await this.deterministicMatches(input, limit)
    if (deterministic.length === 1) {
      return {
        schema: 'sara.object-identity-resolution.v1',
        matches: deterministic,
        ambiguous: false,
        coverage: {
          deterministic_checked: true,
          structured_signal_count: input.structuredSignals?.length ?? 0,
          contextual_candidate_count: input.contextualCandidateRefs?.length ?? 0,
        },
      }
    }

    const structured = await this.structuredMatches(input, limit)
    const contextual = await this.contextualMatches(input, limit)
    const byRef = new Map<string, ObjectIdentityMatch>()
    for (const match of [...deterministic, ...structured, ...contextual]) {
      const current = byRef.get(match.object_ref_id)
      if (!current || match.score > current.score) byRef.set(match.object_ref_id, match)
    }
    const matches = [...byRef.values()].sort((a, b) => b.score - a.score).slice(0, limit)
    if (deterministic.length > 1) {
      for (const match of matches.filter((item) => item.tier === 'deterministic')) {
        match.conflict_flags = unique([
          ...match.conflict_flags,
          'duplicate_deterministic_identifier',
        ])
      }
    }
    return {
      schema: 'sara.object-identity-resolution.v1',
      matches,
      ambiguous:
        deterministic.length > 1 ||
        (matches.length > 1 && matches[0]!.score - matches[1]!.score < 0.15),
      coverage: {
        deterministic_checked: true,
        structured_signal_count: input.structuredSignals?.length ?? 0,
        contextual_candidate_count: input.contextualCandidateRefs?.length ?? 0,
      },
    }
  }

  private async deterministicMatches(
    input: ObjectIdentityResolveInput,
    limit: number
  ): Promise<ObjectIdentityMatch[]> {
    if (!input.sourceProvider || !input.sourceExternalId) return []
    const rows = await this.db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', input.objectType)
      .where('source_provider', '=', input.sourceProvider)
      .where('source_external_id', '=', input.sourceExternalId)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .where(identityVisible('object_ref', input))
      .limit(limit)
      .execute()
    const key = `${normalize(input.sourceProvider)}:${normalize(input.sourceExternalId)}`
    return rows.map((row) => ({
      object_ref_id: row.id,
      object_type: row.object_type,
      object_id: row.object_id,
      tier: 'deterministic',
      score: 1,
      deterministic_key: key,
      evidence_refs: [`object_ref:${row.id}`],
      conflict_flags: [],
    }))
  }

  private async structuredMatches(
    input: ObjectIdentityResolveInput,
    limit: number
  ): Promise<ObjectIdentityMatch[]> {
    const signals = (input.structuredSignals ?? [])
      .map((signal) => ({
        ...signal,
        key: signal.key.trim(),
        value: normalize(signal.value),
        weight: Math.min(Math.max(signal.weight ?? 1, 0.05), 10),
      }))
      .filter((signal) => signal.key && signal.value)
    if (!signals.length) return []
    const keys = unique(signals.map((signal) => signal.key))
    const rows = await this.db
      .selectFrom('prepared_object_field as field')
      .innerJoin('object_ref as object', 'object.id', 'field.object_ref_id')
      .select([
        'object.id',
        'object.object_type',
        'object.object_id',
        'field.field_key',
        'field.value_text',
        'field.is_verified',
      ])
      .where('field.tenant_id', '=', input.tenantId)
      .where('object.object_type', '=', input.objectType)
      .where('object.deleted_at', 'is', null)
      .where('object.no_ai_usage', '=', false)
      .where('object.tenant_id', '=', input.tenantId)
      .where(identityVisible('object', input))
      .where('field.field_key', 'in', keys)
      .limit(limit * Math.max(keys.length, 1) * 4)
      .execute()
    const totals = new Map<
      string,
      { row: (typeof rows)[number]; weight: number; evidence: string[] }
    >()
    const maxWeight = signals.reduce((sum, signal) => sum + signal.weight, 0)
    for (const row of rows) {
      const matching = signals.filter(
        (signal) => signal.key === row.field_key && normalize(row.value_text ?? '') === signal.value
      )
      if (!matching.length) continue
      const current = totals.get(row.id) ?? { row, weight: 0, evidence: [] }
      current.weight += matching.reduce(
        (sum, signal) => sum + signal.weight * (row.is_verified ? 1 : 0.8),
        0
      )
      current.evidence.push(`object_ref:${row.id}`)
      totals.set(row.id, current)
    }
    return [...totals.values()]
      .map(({ row, weight, evidence }) => ({
        object_ref_id: row.id,
        object_type: row.object_type,
        object_id: row.object_id,
        tier: 'structured_match',
        score: Math.min(weight / maxWeight, 0.99),
        deterministic_key: null,
        evidence_refs: unique(evidence),
        conflict_flags: [],
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
  }

  private async contextualMatches(
    input: ObjectIdentityResolveInput,
    limit: number
  ): Promise<ObjectIdentityMatch[]> {
    const refs = unique(input.contextualCandidateRefs ?? []).slice(0, limit)
    if (!refs.length) return []
    const rows = await this.db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', input.objectType)
      .where('id', 'in', refs)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .where(identityVisible('object_ref', input))
      .execute()
    return rows.map((row, index) => ({
      object_ref_id: row.id,
      object_type: row.object_type,
      object_id: row.object_id,
      tier: 'contextual_link',
      score: Math.max(0.2, 0.6 - index * 0.02),
      deterministic_key: null,
      evidence_refs: [`object_ref:${row.id}`],
      conflict_flags: ['contextual_match_requires_review'],
    }))
  }
}
