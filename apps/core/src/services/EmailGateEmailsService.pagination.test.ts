import { describe, expect, it, vi } from 'vitest'
import { sql } from 'kysely'
import { createRecordingKysely } from '../tests/recording-kysely'
import { EmailGateEmailsService, workspaceListSelectionSql } from './EmailGateEmailsService'

// This unit covers SQL selection, not provider/AI execution or detail decoration.
vi.mock('../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('./EmailGateLaneDService', () => ({
  emailClassificationScore: vi.fn(), matchEmailClassificationRule: vi.fn(),
}))
vi.mock('./InboundEmailRulesService', () => ({ InboundEmailRulesService: vi.fn() }))

const input = { tenantId: '11111111-1111-4111-8111-111111111111', userId: '22222222-2222-4222-8222-222222222222' }
const options = { limit: 50, offset: 100, sortPreset: 'all' as const, includeSkipped: true,
  actionableOnly: false, processingState: null, skipReasonFilter: null }

describe('email workspace SQL pagination', () => {
  it('counts the complete filtered population, pages in SQL, and returns totals for an empty page', async () => {
    const metrics = { total_rows: 47, processing: { skip_reasons: [{ reason: 'bulk_band', count: 8 }] } }
    const { db, queries } = createRecordingKysely(index => index===0?[{reason:'eligible',count:47,ids:[]}]:index === 2 ? [{ ids: [], metrics }] : [])
    const result = await new EmailGateEmailsService(db).list({ ...input, timeframe: 'all', offset: 100 })
    expect(result.meta).toMatchObject({ total: 47, returned: 0, offset: 100 })
    expect(result.metrics.processing.skip_reasons).toEqual([{ reason: 'bulk_band', label: 'Bulk band', count: 8 }])
    expect(result.rows).toEqual([])
    expect(queries).toHaveLength(3)
    const selection = queries[2]!
    expect(selection.sql).toContain('FROM filtered\n  ')
    expect(selection.sql).toContain('SELECT id,ordinal FROM filtered ORDER BY ordinal LIMIT')
    expect(selection.sql).toContain('received_at DESC,ingested_at DESC,id DESC) AS ordinal')
    expect(selection.sql).toContain('jsonb_agg(id ORDER BY ordinal)')
    expect(selection.parameters.slice(-2)).toEqual([50, 100])
    expect(selection.sql).not.toContain('FROM contact c')
    expect(selection.sql).toContain('"em"."tenant_id" =')
    expect(selection.sql).toContain('"em"."user_id" =')
    expect(selection.sql).not.toContain('sara_email_message_effective_kind(')
    expect(selection.sql).toContain("CASE WHEN em.ai_processing_state='skipped' THEN")
    expect(selection.sql).toContain("ELSE NULL::jsonb END as \"flags\"")
    expect(selection.sql).not.toContain('SELECT base.*')
    expect(selection.sql).not.toContain('d.top_hat_candidates_json')
  })

  it('keeps derived filters before the page and retains personal feedback precedence and latest judgments', () => {
    const { db } = createRecordingKysely(() => [])
    const query = workspaceListSelectionSql(sql`SELECT * FROM email_message WHERE tenant_id=${input.tenantId}`,
      { ...input, known_sender: false, importance_band: 'high', urgency_band: 'normal',
        lane_a_decision: 'keep_high', lane_b_route: 'priority', hat_id: input.userId },
      { ...options, includeSkipped: false, actionableOnly: true, processingState: 'skipped', skipReasonFilter: 'unrecorded' }).compile(db)
    expect(query.sql).toContain("COALESCE(ci.value,ri.value,CASE WHEN offer.email_message_id IS NOT NULL THEN 'low' END,d.importance_band)")
    expect(query.sql).toContain('LEFT JOIN public.email_index_classification offer')
    expect(query.sql).toContain('"offer"."source_revision" IS NOT DISTINCT FROM "base"."email_index_source_revision"')
    expect(query.sql).toContain('SELECT DISTINCT ON (r.email_id)')
    expect(query.sql).toContain('ORDER BY r.email_id,r.processed_at DESC,r.created_at DESC')
    expect(query.sql.match(/r.email_id=ANY\(ARRAY\(SELECT id FROM base\)\)/g)).toHaveLength(3)
    expect(query.sql).toContain('FULL JOIN latest_a a ON a.email_id=base.id')
    expect(query.sql).toContain('FULL JOIN latest_b b ON b.email_id=base.id')
    expect(query.sql).toContain('FULL JOIN latest_d d ON d.email_id=base.id')
    expect(query.sql).toContain('ORDER BY (r.scope=\'sender\') DESC,r.created_at DESC,r.id DESC')
    expect(query.sql).toContain('skip_reason IS NULL')
    expect(query.sql).toContain('decision_status IS DISTINCT FROM \'skipped\'')
    expect(query.sql).toContain('known_sender=')
    expect(query.sql).toContain('FROM contact c')
    expect(query.sql).toContain('d.top_hat_candidates_json')
    expect(query.sql.indexOf('WHERE TRUE AND')).toBeLessThan(query.sql.indexOf('page AS'))
    expect(query.parameters).toContain(false)
    expect(query.parameters).toContain(input.tenantId)
  })
  it('matches complete bodies once and reuses all matched IDs for counts and pagination',async()=>{
    const id='33333333-3333-4333-8333-333333333333'
    const metrics={total_rows:1,processing:{skip_reasons:[]}}
    const {db,queries}=createRecordingKysely(index=>index===0?[{reason:'eligible',count:1,ids:[id]}]
      :index===2?[{ids:[],metrics}]:[])
    await new EmailGateEmailsService(db).list({...input,timeframe:'all',search:'unique-body-term'})
    expect(queries[0]!.sql).toContain('array_agg(id)')
    expect(queries[0]!.sql).toContain('public.sara_email_workspace_search_candidates(')
    for(const query of queries.slice(1)){
      expect(query.sql).not.toContain(' ilike ')
      expect(query.sql).toContain('em.id=ANY(')
      expect(query.parameters).toContainEqual([id])
      expect(query.parameters).toContain(input.tenantId)
      expect(query.parameters).toContain(input.userId)
    }
  })

})
