import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, sql } from 'kysely'
import { emailReplyCandidateProjectionSql, emailReplyEvidenceSql, emailReplyLegacyStateSql } from './EmailReplyEvidence'

const db = new Kysely<Record<string, never>>({ dialect: {
  createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
  createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
} })
function evidence(input: Partial<Pick<Parameters<typeof emailReplyEvidenceSql>[0], 'assessStoredCorrespondence' | 'coverageComplete' | 'replyDirection' | 'normalizedReplyColumns' | 'baseMetadata'>> = {}) {
  return sql`SELECT ${emailReplyEvidenceSql({ messageAlias: 'em',
    authorizedMessages: sql`SELECT * FROM authorized_reply_candidates`, asOf: new Date('2026-11-05T05:00:00Z'),
    normalizedReplyColumns: true, ...input })} FROM delivered_mail em`.compile(db)
}
function noReplyCondition(query: ReturnType<typeof evidence>) {
  const state = query.sql.slice(query.sql.indexOf("'state', CASE"), query.sql.indexOf("'display_state',"))
  const flags = state.match(/WHEN \(\$(\d+) OR\s*\(\$(\d+) AND judgment.id IS NULL\)\) THEN 'no_evidence'/)
  if (!flags) throw new Error('Missing guarded stored-reply assessment condition')
  return { state, inverseComplete: query.parameters[Number(flags[1]) - 1], storedAssessed: query.parameters[Number(flags[2]) - 1] }
}

describe('5.46 stored correspondence reply assessment', () => {
  it('opts delivered inbound messages into a local no-observed-reply result without claiming complete provider coverage', () => {
    const query = evidence({ assessStoredCorrespondence: true })
    expect(noReplyCondition(query)).toMatchObject({ inverseComplete: false, storedAssessed: true })
    const coverage = query.sql.match(/'complete',\$(\d+)::boolean/)
    expect(coverage).not.toBeNull()
    expect(query.parameters[Number(coverage![1]) - 1]).toBe(false)
    expect(query.sql).toContain("THEN 'kein Antwortbeleg' ELSE 'noch nicht bewertet'")
    expect(query.sql).toContain("THEN 'no_reply_in_observed_correspondence'")
    const legacy = sql`SELECT ${emailReplyLegacyStateSql(sql`stored_evidence`)}`.compile(db)
    expect(legacy.sql).toContain("WHEN 'no_evidence' THEN 'no_reply_detected'")
  })

  it('leaves non-opted-in readers and incomplete inverse reads unassessed', () => {
    expect(noReplyCondition(evidence())).toMatchObject({ inverseComplete: false, storedAssessed: false })
    expect(noReplyCondition(evidence({ assessStoredCorrespondence: true, replyDirection: 'counterparty' })))
      .toMatchObject({ inverseComplete: false, storedAssessed: false })
    expect(noReplyCondition(evidence({ replyDirection: 'counterparty', coverageComplete: true })))
      .toMatchObject({ inverseComplete: true, storedAssessed: false })
  })

  it('keeps recorded decisions and actual reply evidence ahead of the no-observed-reply fallback', () => {
    const { state } = noReplyCondition(evidence({ assessStoredCorrespondence: true }))
    const localGuard = state.indexOf('AND judgment.id IS NULL')
    for (const branch of ["candidate.is_chain THEN 'confirmed'", "candidate.id IS NOT NULL THEN 'probable'",
      "judgment.revoked_at IS NOT NULL THEN 'not_assessed'", "judgment.state='resolved' THEN 'resolved'",
      "judgment.state='required' THEN 'no_evidence'"]) {
      expect(state.indexOf(branch)).toBeGreaterThanOrEqual(0)
      expect(state.indexOf(branch)).toBeLessThan(localGuard)
    }
    // A same-thread candidate stays probable, never projected as RFC/provider confirmation.
    const legacy = sql`SELECT ${emailReplyLegacyStateSql(sql`stored_evidence`)}`.compile(db)
    expect(legacy.sql).not.toContain("WHEN 'probable' THEN 'replied_after_confirmed'")
  })

  it('searches only the supplied authorized stored population with tenant, owner, direction and reply-time guards', () => {
    const query = evidence({ assessStoredCorrespondence: true })
    for (const predicate of ['FROM (SELECT * FROM authorized_reply_candidates) reply',
      'reply.tenant_id=em.tenant_id AND reply.user_id=em.user_id',
      'reply.reply_owned_sender', 'reply.deleted_at IS NULL', 'reply.superseded_by_message_id IS NULL',
      'reply.sent_at>COALESCE(em.received_at,em.sent_at)', 'reply.sent_at<=',
      'reply.source_account_id=em.source_account_id', 'reply.thread_id=em.thread_id']) {
      expect(query.sql.replaceAll('"', '')).toContain(predicate)
    }
  })
})


describe('5.46 reply candidate page preselection', () => {
  const at = new Date('2026-11-05T05:00:00Z')
  it('retains the original unrestricted candidate projection when no delivered-page population is supplied', () => {
    const query = emailReplyCandidateProjectionSql(sql`SELECT * FROM authorized_reply_candidates`, at).compile(db)
    expect(query.sql).not.toContain('reply_page_keys')
    expect(query.sql).toContain('FROM (SELECT * FROM authorized_reply_candidates) candidate')
  })
  it('prefilters before rich projection using a same-account thread or either valid base RFC id across accounts', () => {
    const query = emailReplyCandidateProjectionSql(sql`SELECT * FROM authorized_reply_candidates`, at,
      sql`earliest_reply_at`, sql`SELECT * FROM delivered_page`).compile(db)
    expect(query.sql).toContain('reply_page_keys AS MATERIALIZED')
    expect(query.sql).toContain('FROM (SELECT * FROM delivered_page) base')
    expect(query.sql).toContain("THEN btrim(base.message_id_header,' <>') END AS header_id")
    expect(query.sql).toContain("THEN btrim(base.internet_message_id,' <>') END AS internet_id")
    expect(query.sql).toContain('SELECT header_id AS rfc_id FROM reply_page_keys')
    expect(query.sql).toContain('UNION SELECT internet_id AS rfc_id FROM reply_page_keys')
    expect(query.sql).toContain('(candidate.source_account_id,candidate.thread_id) IN (')
    expect(query.sql).toContain('OR btrim(COALESCE(')
    expect(query.sql).toContain('OR EXISTS (SELECT 1 FROM unnest(COALESCE(')
    expect(query.sql).toContain("WHERE btrim(header.value,' <>') IN (SELECT rfc_id FROM reply_page_rfc_ids)")
    expect(query.sql).toContain('OFFSET 0) candidate')
    expect(query.sql).toContain('AS reply_owned_sender')
    expect(query.parameters.filter(value => value === at)).toHaveLength(2)
  })
})


describe('5.46 reply evidence base-kind work gate', () => {
  it.each([
    { replyDirection: 'owner' as const, baseKind: 'received', assessJudgment: true },
    { replyDirection: 'counterparty' as const, baseKind: 'sent', assessJudgment: false },
  ])('does not scan reply or judgment candidates for non-applicable base messages (%s)', ({ replyDirection, baseKind, assessJudgment }) => {
    const query = evidence({ replyDirection, assessStoredCorrespondence: true })
    const candidate = query.sql.match(/WHERE reply_base.kind=\$(\d+)\s+AND reply.tenant_id=/)
    expect(candidate).not.toBeNull()
    expect(query.parameters[Number(candidate![1]) - 1]).toBe(baseKind)
    const judgment = query.sql.match(/WHERE \$(\d+) AND reply_base.kind=\$(\d+)\s+AND decision.tenant_id=/)
    expect(judgment).not.toBeNull()
    expect(query.parameters[Number(judgment![1]) - 1]).toBe(assessJudgment)
    expect(query.parameters[Number(judgment![2]) - 1]).toBe(baseKind)
  })
})


describe('5.46 materialized base reply metadata', () => {
  const baseMetadata = { kind: sql`em.read_kind`, providerFlags: sql`em.read_provider_flags` }
  it('reuses only explicitly supplied canonical base fields in normalized mode', () => {
    const query = evidence({ baseMetadata })
    expect(query.sql).toContain('(SELECT em.read_kind AS kind,')
    expect(query.sql).toContain('em.read_provider_flags AS provider_flags OFFSET 0) reply_base')
    expect(query.sql).toContain('WHERE reply_base.kind=')
    expect(query.sql).toContain("reply_base.provider_flags->>'answered'")
    expect(query.sql).not.toContain('email_message_effective_kind_v1')
  })
  it('keeps canonical base decoding as the default and ignores cached fields outside normalized mode', () => {
    const canonical = evidence()
    expect(canonical.sql).toContain('email_message_effective_kind_v1')
    expect(canonical.sql).not.toContain('em.read_kind')
    const nonNormalized = evidence({ baseMetadata, normalizedReplyColumns: false })
    expect(nonNormalized.sql).toContain('email_message_effective_kind_v1')
    expect(nonNormalized.sql).not.toContain('em.read_kind')
    expect(nonNormalized.sql).not.toContain('em.read_provider_flags')
  })
})
