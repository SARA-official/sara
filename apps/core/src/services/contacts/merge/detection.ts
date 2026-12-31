import { createHash } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { contactActor } from '../labels/service'

/** 2: shared, unverified email addresses (canonical links and the legacy record) as review evidence. */
export const DUPLICATE_RULE_VERSION = 2
const MAX_BLOCK_SIZE = 20
/**
 * An unverified address shared by more contacts than this is treated as a shared mailbox, not
 * as evidence about any pair of them.
 */
const MAX_ADDRESS_BLOCK_SIZE = 3
/** The address shape `normalizeChannel('email', …)` accepts, as a Postgres regular expression. */
const EMAIL_PATTERN = '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$'

export interface DuplicateSignal {
  left_id: string
  right_id: string
  /**
   * `shared_address`: the same email address on both contacts, neither link flagged ambiguous or
   * disproved — from canonical links and, until the backfill has run, the legacy record. It is
   * review evidence only: an address can be shared, and it never makes a pair `strong`.
   */
  rule: 'verified_channel' | 'external_source' | 'shared_address'
  evidence_ref: string
  left_version: number
  right_version: number
  name_agrees: boolean
  conflicting_name: boolean
}

export interface DuplicateCandidate {
  contact_ids: [string, string]
  fingerprint: string
  rule_version: number
  signal_class: 'strong' | 'review'
  confidence: number
  evidence: Array<{ rule: DuplicateSignal['rule']; ref: string }>
  conflicts: string[]
  computed_at: string
  source_watermark: string | null
  dismissed: boolean
  review_reason: string | null
  decision_version: number | null
  versions: Record<string, number>
}

export class ContactDuplicateError extends Error {
  constructor(readonly code: 'invalid_request' | 'conflict') {
    super(code)
  }
}

export function assessDuplicate(
  signals: DuplicateSignal[],
  computedAt: string
): DuplicateCandidate {
  if (!signals.length) throw new Error('empty_duplicate_evidence')
  const first = signals[0]!
  const ids = [first.left_id, first.right_id].sort() as [string, string]
  const evidence = [
    ...new Map(
      signals.map((s) => [
        `${s.rule}:${s.evidence_ref}`,
        {
          rule: s.rule,
          ref: s.evidence_ref,
        },
      ])
    ).values(),
  ].sort((a, b) => `${a.rule}:${a.ref}`.localeCompare(`${b.rule}:${b.ref}`))
  const conflicts = first.conflicting_name ? ['name_mismatch'] : []
  // Only confirmed identity counts towards `strong`; a shared, unverified address never does.
  const confirmed = evidence.filter((e) => e.rule !== 'shared_address')
  const strong =
    evidence.some((e) => e.rule === 'external_source') ||
    (confirmed.length > 1 && first.name_agrees)
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        ids,
        versions: [first.left_version, first.right_version],
        evidence,
        rule_version: DUPLICATE_RULE_VERSION,
      })
    )
    .digest('hex')
  return {
    contact_ids: ids,
    fingerprint,
    rule_version: DUPLICATE_RULE_VERSION,
    signal_class: strong ? 'strong' : 'review',
    confidence: strong ? 0.9 : first.conflicting_name ? 0.35 : 0.6,
    evidence,
    conflicts,
    computed_at: computedAt,
    source_watermark: fingerprint,
    dismissed: false,
    review_reason: null,
    decision_version: null,
    versions: { [first.left_id]: first.left_version, [first.right_id]: first.right_version },
  }
}

interface CandidateRow extends DuplicateSignal {
  total_count: number
  decision_status: 'dismissed' | 'open' | null
  decision_fingerprint: string | null
  /** False for a dismissed pair loaded only to validate its dismissal, not for this page. */
  in_page?: boolean | null
  decision_reason: string | null
  decision_version: number | null
}

/** Only indexed equality blocks generate pairs. Shared/high-fanout keys are excluded. */
export class ContactDuplicateService {
  constructor(private readonly db: Kysely<Database>) {}

  async list(request: FastifyRequest, offset: number, limit: number, pair?: [string, string]) {
    const { tenantId } = contactActor(request)
    const pairFilter = pair
      ? sql`AND a.person_id = ${pair[0]}::uuid AND b.person_id = ${pair[1]}::uuid`
      : sql``
    const computedAt = new Date().toISOString()
    const rows = (
      await sql<CandidateRow>`
      WITH channel_blocks AS (
        SELECT contact_point_id FROM public.contact_channel_link
        WHERE tenant_id = ${tenantId}::uuid AND valid_to IS NULL
          AND verified IS TRUE AND ambiguous IS FALSE
        GROUP BY contact_point_id HAVING count(DISTINCT person_id) BETWEEN 2 AND ${MAX_BLOCK_SIZE}
      ), source_blocks AS (
        SELECT external_contact_id FROM public.contact_source_link
        WHERE tenant_id = ${tenantId}::uuid AND external_contact_id IS NOT NULL
          AND unlinked_at IS NULL
        GROUP BY external_contact_id HAVING count(DISTINCT person_id) BETWEEN 2 AND ${MAX_BLOCK_SIZE}
      ), address_values AS (
        -- Current email addresses: canonical links, and the legacy record, which carries every
        -- address until the backfill has copied it (and whatever older writers add after that).
        SELECT l.person_id, point.value_norm AS address
        FROM public.contact_channel_link l
        JOIN public.contact_point point ON point.id = l.contact_point_id
          AND point.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${tenantId}::uuid AND l.valid_to IS NULL AND l.type = 'email'
        UNION
        SELECT p.id, lower(btrim(CASE jsonb_typeof(entry.value)
            WHEN 'string' THEN entry.value #>> '{}'
            WHEN 'object' THEN coalesce(entry.value->>'value', entry.value->>'email',
              entry.value->>'address', entry.value->>'raw') END))
        FROM public.contact p
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(p.contacts->'emails') = 'array'
            THEN p.contacts->'emails' ELSE '[]'::jsonb END
          || CASE WHEN jsonb_typeof(p.contacts->'email') IN ('string', 'object')
            THEN jsonb_build_array(p.contacts->'email') ELSE '[]'::jsonb END
        ) entry(value)
        WHERE p.tenant_id = ${tenantId}::uuid
      ), address_evidence AS (
        -- Active contacts only, and never an address one of them has flagged as shared
        -- (ambiguous) or disproved (verified = false).
        SELECT DISTINCT v.person_id, v.address FROM address_values v
        JOIN public.contact ap ON ap.id = v.person_id AND ap.tenant_id = ${tenantId}::uuid
        WHERE v.address ~ ${EMAIL_PATTERN}
          AND ap.deleted_at IS NULL AND ap.metadata->>'merged_into_contact_id' IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.contact_merge_redirect ar
            WHERE ar.tenant_id = ${tenantId}::uuid AND ar.source_id = ap.id)
          AND NOT EXISTS (
            SELECT 1 FROM public.contact_channel_link x
            JOIN public.contact_point xp ON xp.id = x.contact_point_id AND xp.tenant_id = x.tenant_id
            WHERE x.tenant_id = ${tenantId}::uuid AND x.person_id = v.person_id
              AND x.valid_to IS NULL AND x.type = 'email' AND xp.value_norm = v.address
              AND (x.ambiguous OR x.verified IS FALSE))
      ), address_blocks AS (
        SELECT address FROM address_evidence GROUP BY address
        HAVING count(DISTINCT person_id) BETWEEN 2 AND ${MAX_ADDRESS_BLOCK_SIZE}
      ), signals AS (
        SELECT a.person_id AS left_id, b.person_id AS right_id,
          'verified_channel'::text AS rule, a.contact_point_id::text AS evidence_ref
        FROM channel_blocks k
        JOIN public.contact_channel_link a ON a.contact_point_id = k.contact_point_id
          AND a.tenant_id = ${tenantId}::uuid AND a.valid_to IS NULL
          AND a.verified IS TRUE AND a.ambiguous IS FALSE
        JOIN public.contact_channel_link b ON b.contact_point_id = k.contact_point_id
          AND b.tenant_id = ${tenantId}::uuid AND b.valid_to IS NULL
          AND b.verified IS TRUE AND b.ambiguous IS FALSE AND a.person_id < b.person_id
        ${pairFilter}
        UNION ALL
        SELECT a.person_id, b.person_id, 'external_source'::text,
          a.external_contact_id::text
        FROM source_blocks k
        JOIN public.contact_source_link a ON a.external_contact_id = k.external_contact_id
          AND a.tenant_id = ${tenantId}::uuid AND a.unlinked_at IS NULL
        JOIN public.contact_source_link b ON b.external_contact_id = k.external_contact_id
          AND b.tenant_id = ${tenantId}::uuid AND b.unlinked_at IS NULL
          AND a.person_id < b.person_id
        ${pairFilter}
        UNION ALL
        SELECT a.person_id, b.person_id, 'shared_address'::text, k.address
        FROM address_blocks k
        JOIN address_evidence a ON a.address = k.address
        JOIN address_evidence b ON b.address = k.address AND a.person_id < b.person_id
        ${pairFilter}
          -- The verified rule already names this address for this pair; one fact, one signal.
          AND NOT EXISTS (
            SELECT 1 FROM public.contact_channel_link va
            JOIN public.contact_channel_link vb ON vb.contact_point_id = va.contact_point_id
              AND vb.tenant_id = va.tenant_id
            JOIN public.contact_point vp ON vp.id = va.contact_point_id AND vp.tenant_id = va.tenant_id
            WHERE va.tenant_id = ${tenantId}::uuid AND va.person_id = a.person_id
              AND vb.person_id = b.person_id AND vp.type = 'email' AND vp.value_norm = k.address
              AND va.valid_to IS NULL AND vb.valid_to IS NULL
              AND va.verified IS TRUE AND vb.verified IS TRUE
              AND va.ambiguous IS FALSE AND vb.ambiguous IS FALSE)
      ), candidates AS (
        SELECT s.*, p.record_version AS left_version, q.record_version AS right_version,
          lower(btrim(p.first_name || ' ' || p.last_name)) =
            lower(btrim(q.first_name || ' ' || q.last_name)) AS name_agrees,
          lower(btrim(p.first_name || ' ' || p.last_name)) <>
            lower(btrim(q.first_name || ' ' || q.last_name)) AS conflicting_name
        FROM signals s
        JOIN public.contact p ON p.id = s.left_id AND p.tenant_id = ${tenantId}::uuid
        JOIN public.contact q ON q.id = s.right_id AND q.tenant_id = ${tenantId}::uuid
        WHERE p.metadata->>'merged_into_contact_id' IS NULL
          AND q.metadata->>'merged_into_contact_id' IS NULL
          AND p.deleted_at IS NULL AND q.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.contact_merge_redirect r
            WHERE r.tenant_id = ${tenantId}::uuid AND r.source_id IN (p.id, q.id))
      ), pairs AS (
        SELECT DISTINCT left_id, right_id FROM candidates
      ), page AS (
        SELECT * FROM pairs
        ORDER BY left_id, right_id OFFSET ${offset} LIMIT ${limit}
      ), dismissed AS (
        -- Human decisions, so few: their evidence is loaded to tell a still-valid dismissal from
        -- one that the pair's changed evidence has reopened, which is what makes open_total exact.
        SELECT p.left_id, p.right_id FROM pairs p
        JOIN public.contact_duplicate_decision dd ON dd.tenant_id = ${tenantId}::uuid
          AND dd.pair_key = p.left_id::text || ':' || p.right_id::text AND dd.status = 'dismissed'
      ), wanted AS (
        SELECT left_id, right_id, bool_or(in_page) AS in_page FROM (
          SELECT left_id, right_id, true AS in_page FROM page
          UNION ALL SELECT left_id, right_id, false FROM dismissed
        ) w GROUP BY left_id, right_id
      )
      SELECT c.*, wanted.in_page, d.status AS decision_status,
        d.input_fingerprint AS decision_fingerprint,
        d.reason AS decision_reason, d.record_version AS decision_version,
        summary.total_count FROM (SELECT count(*)::integer AS total_count FROM pairs) summary
      LEFT JOIN wanted ON true LEFT JOIN candidates c USING (left_id, right_id)
      LEFT JOIN public.contact_duplicate_decision d ON d.tenant_id = ${tenantId}::uuid
        AND d.pair_key = c.left_id::text || ':' || c.right_id::text
      ORDER BY c.left_id, c.right_id, c.rule, c.evidence_ref
    `.execute(this.db)
    ).rows
    const byPair = new Map<string, CandidateRow[]>()
    for (const row of rows) {
      if (!row.left_id || !row.right_id) continue
      const key = `${row.left_id}:${row.right_id}`
      byPair.set(key, [...(byPair.get(key) ?? []), row])
    }
    const assessed = [...byPair.values()].map((signals) => {
      const candidate = assessDuplicate(signals, computedAt)
      const decision = signals[0]!
      return {
        inPage: decision.in_page !== false,
        item: {
          ...candidate,
          dismissed:
            decision.decision_status === 'dismissed' &&
            decision.decision_fingerprint === candidate.fingerprint,
          review_reason: decision.decision_reason,
          decision_version: decision.decision_version,
        },
      }
    })
    const total = rows[0]?.total_count ?? 0
    return {
      items: assessed.filter((entry) => entry.inPage).map((entry) => entry.item),
      total,
      // Every pair minus the dismissals whose evidence has not changed since the decision.
      open_total: total - assessed.filter((entry) => entry.item.dismissed).length,
      offset,
      limit,
      coverage: {
        quality: 'partial' as const,
        reason_codes: ['high_fanout_identity_keys_excluded'],
        max_block_size: MAX_BLOCK_SIZE,
      },
    }
  }

  async decide(
    request: FastifyRequest,
    input: {
      contactIds: [string, string]
      fingerprint: string
      expectedVersion: number | null
      action: 'dismiss' | 'reopen'
      reason?: string
    }
  ) {
    const { tenantId, userId } = contactActor(request, 'assign')
    const pair = [...input.contactIds].sort() as [string, string]
    if (
      pair[0] === pair[1] ||
      !/^[a-f0-9]{64}$/.test(input.fingerprint) ||
      (input.action === 'dismiss' && !input.reason?.trim())
    ) {
      throw new ContactDuplicateError('invalid_request')
    }
    const current = (await this.list(request, 0, 1, pair)).items[0]
    if (!current || current.fingerprint !== input.fingerprint) {
      throw new ContactDuplicateError('conflict')
    }
    const pairKey = `${pair[0]}:${pair[1]}`
    const status = input.action === 'dismiss' ? 'dismissed' : 'open'
    const version =
      input.expectedVersion === null
        ? (
            await sql<{ record_version: number }>`
          INSERT INTO public.contact_duplicate_decision
            (tenant_id, pair_key, source_id, target_id, input_fingerprint,
             rule_version, status, reason, actor_id, record_version)
          VALUES (${tenantId}::uuid, ${pairKey}, ${pair[0]}::uuid,
            ${pair[1]}::uuid, ${input.fingerprint}, ${DUPLICATE_RULE_VERSION},
            ${status}, ${input.reason?.trim() ?? null}, ${userId}::uuid, 1)
          ON CONFLICT (tenant_id, pair_key) DO NOTHING RETURNING record_version
        `.execute(this.db)
          ).rows[0]?.record_version
        : (
            await sql<{ record_version: number }>`
          UPDATE public.contact_duplicate_decision SET
            input_fingerprint = ${input.fingerprint}, rule_version = ${DUPLICATE_RULE_VERSION},
            status = ${status}, reason = ${input.reason?.trim() ?? null},
            actor_id = ${userId}::uuid, record_version = record_version + 1,
            updated_at = now()
          WHERE tenant_id = ${tenantId}::uuid AND pair_key = ${pairKey}
            AND record_version = ${input.expectedVersion}
          RETURNING record_version
        `.execute(this.db)
          ).rows[0]?.record_version
    if (!version) throw new ContactDuplicateError('conflict')
    return {
      ...current,
      dismissed: status === 'dismissed',
      review_reason: input.reason?.trim() ?? null,
      decision_version: version,
    }
  }
}
