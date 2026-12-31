import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { ContactMergeError, digest } from './types'

const RULE_VERSION = 1

interface PairRow {
  left_id: string
  right_id: string
  left_name: string
  right_name: string
  channel_ids: string[] | null
  source_ids: string[] | null
  left_version: number
  right_version: number
  decision_status: 'dismissed' | 'open' | null
  decision_reason: string | null
  decision_version: number | null
  decision_fingerprint: string | null
}

export interface DuplicateGroup {
  contact_ids: [string, string]
  names: [string, string]
  rule_version: number
  signal_class: 'source_identity' | 'verified_channel'
  confidence: 'high' | 'review'
  evidence: Array<{ kind: 'source_identity' | 'verified_channel'; ref: string }>
  conflicts: string[]
  input_fingerprint: string
  dismissed: boolean
  review_reason: string | null
  decision_version: number | null
}

/** Each blocking key admits exactly two contacts. Large/shared blocks never generate pairwise work. */
export class ContactDuplicateService {
  constructor(private readonly db: Kysely<Database>) {}

  private async pairs(tenantId: string): Promise<PairRow[]> {
    return (
      await sql<PairRow>`
      with channel_keys as (
        select l.tenant_id, l.contact_point_id,
          min(l.person_id) as left_id, max(l.person_id) as right_id
        from public.contact_channel_link l
        where l.tenant_id = ${tenantId}::uuid and l.valid_to is null
          and l.verified is true and l.ambiguous is false
        group by l.tenant_id, l.contact_point_id
        having count(distinct l.person_id) = 2
      ), source_keys as (
        select l.tenant_id, l.source_account_id, l.source_object_id,
          min(l.person_id) as left_id, max(l.person_id) as right_id
        from public.contact_source_link l
        where l.tenant_id = ${tenantId}::uuid and l.unlinked_at is null
        group by l.tenant_id, l.source_account_id, l.source_object_id
        having count(distinct l.person_id) = 2
      ), signals as (
        select left_id, right_id, 'channel'::text as kind, contact_point_id::text as ref
        from channel_keys
        union all
        select left_id, right_id, 'source'::text as kind,
          source_account_id::text || ':' || source_object_id as ref
        from source_keys
      ), pairs as (
        select left_id, right_id,
          array_agg(distinct ref) filter (where kind = 'channel') as channel_ids,
          array_agg(distinct ref) filter (where kind = 'source') as source_ids
        from signals group by left_id, right_id
      )
      select pairs.*, concat_ws(' ', a.first_name, a.last_name) as left_name,
        concat_ws(' ', b.first_name, b.last_name) as right_name,
        a.record_version as left_version, b.record_version as right_version,
        d.status as decision_status, d.reason as decision_reason,
        d.record_version as decision_version, d.input_fingerprint as decision_fingerprint
      from pairs
      join public.contact a on a.id = pairs.left_id and a.tenant_id = ${tenantId}::uuid
      join public.contact b on b.id = pairs.right_id and b.tenant_id = ${tenantId}::uuid
      left join public.contact_duplicate_decision d
        on d.tenant_id = ${tenantId}::uuid and d.source_id = pairs.left_id
          and d.target_id = pairs.right_id
      where a.metadata->>'merged_into_contact_id' is null
        and b.metadata->>'merged_into_contact_id' is null
        and a.deleted_at is null and b.deleted_at is null
        and not exists (select 1 from public.contact_merge_redirect r
          where r.tenant_id = ${tenantId}::uuid and r.source_id in (a.id, b.id))
      order by pairs.left_id, pairs.right_id
    `.execute(this.db)
    ).rows
  }

  async list(tenantId: string, page: number, pageSize: number) {
    if (
      !Number.isInteger(page) ||
      page < 1 ||
      !Number.isInteger(pageSize) ||
      pageSize < 1 ||
      pageSize > 100
    )
      throw new ContactMergeError('invalid_request')
    const rows = await this.pairs(tenantId)
    const groups = rows.map((row): DuplicateGroup => {
      const evidence: DuplicateGroup['evidence'] = [
        ...(row.source_ids ?? []).map((ref) => ({ kind: 'source_identity' as const, ref })),
        ...(row.channel_ids ?? []).map((ref) => ({ kind: 'verified_channel' as const, ref })),
      ]
      const input_fingerprint = digest([
        RULE_VERSION,
        row.left_id,
        row.right_id,
        row.left_version,
        row.right_version,
        evidence.map((item) => [item.kind, item.ref]).sort(),
      ])
      const sameName =
        row.left_name.trim().toLocaleLowerCase() === row.right_name.trim().toLocaleLowerCase()
      return {
        contact_ids: [row.left_id, row.right_id],
        names: [row.left_name, row.right_name],
        rule_version: RULE_VERSION,
        signal_class: row.source_ids?.length ? 'source_identity' : 'verified_channel',
        confidence: row.source_ids?.length ? 'high' : 'review',
        evidence,
        conflicts: sameName ? [] : ['name'],
        input_fingerprint,
        dismissed:
          row.decision_status === 'dismissed' && row.decision_fingerprint === input_fingerprint,
        review_reason: row.decision_reason,
        decision_version: row.decision_version,
      }
    })
    return {
      items: groups.slice((page - 1) * pageSize, page * pageSize),
      total: groups.length,
      page,
      page_size: pageSize,
      computed_at: new Date().toISOString(),
      source_watermark: digest(groups.map((group) => group.input_fingerprint)),
    }
  }

  async decide(input: {
    tenantId: string
    userId: string
    ids: [string, string]
    fingerprint: string
    expectedVersion: number | null
    action: 'dismiss' | 'reopen'
    reason?: string
  }) {
    const [left, right] = [...input.ids].sort()
    if (left === right || input.fingerprint.length !== 64)
      throw new ContactMergeError('invalid_request')
    const current = (await this.list(input.tenantId, 1, 100)).items.find(
      (item) => item.contact_ids[0] === left && item.contact_ids[1] === right
    )
    if (!current || current.input_fingerprint !== input.fingerprint)
      throw new ContactMergeError('conflict')
    if (input.action === 'dismiss' && !input.reason?.trim())
      throw new ContactMergeError('invalid_request')
    const status = input.action === 'dismiss' ? 'dismissed' : 'open'
    const row = (
      await sql<{ record_version: number }>`
      insert into public.contact_duplicate_decision
        (tenant_id, source_id, target_id, pair_key, input_fingerprint, rule_version,
         status, reason, actor_id, record_version)
      select ${input.tenantId}::uuid, ${left}::uuid, ${right}::uuid, ${`${left}:${right}`},
        ${input.fingerprint}, ${RULE_VERSION}, ${status}, ${input.reason?.trim() ?? null},
        ${input.userId}::uuid, 1
      where ${input.expectedVersion}::integer is null
      on conflict (tenant_id, pair_key) do update set
        input_fingerprint = excluded.input_fingerprint, rule_version = excluded.rule_version,
        status = excluded.status, reason = excluded.reason, actor_id = excluded.actor_id,
        record_version = contact_duplicate_decision.record_version + 1, updated_at = now()
      where contact_duplicate_decision.record_version = ${input.expectedVersion}::integer
      returning record_version
    `.execute(this.db)
    ).rows[0]
    if (!row) throw new ContactMergeError('conflict')
    return {
      ...current,
      dismissed: status === 'dismissed',
      review_reason: input.reason ?? null,
      decision_version: row.record_version,
    }
  }
}
