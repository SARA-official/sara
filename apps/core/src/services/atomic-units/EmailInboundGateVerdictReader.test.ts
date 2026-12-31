import { createRecordingKysely } from '../../tests/recording-kysely'
import { describe, expect, it } from 'vitest'

import { ENRICHMENT_KEEP_GATE_DECISIONS } from '../../heartbeat/lanes/emailEnrichLane'
import {
  EMAIL_INBOUND_GATE_KEEP_DECISIONS,
  KyselyEmailInboundGateVerdictReader,
  classifyEmailInboundGateVerdict,
  emailInboundGateAdmits,
} from './EmailInboundGateVerdictReader'

const kept = { direction: 'inbound', gateState: 'done', gateDecision: 'keep_normal', bulkBand: null }

describe('saved mail labels for authorized IDs', () => {
  it('batches independent spam facts and completed decisions under the requested tenant', async () => {
    const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const ids = Array.from({ length: 5 }, (_, i) => `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb${i}`)
    const { db, queries } = createRecordingKysely(() => [
      { id: ids[0], folder_role: 'spam', gate_state: 'done', gate_decision: 'drop' },
      { id: ids[1], triage_route: 'spam', gate_state: 'done', gate_decision: 'quarantine' },
      { id: ids[2], rspamd_action: 'discard', gate_state: 'pending', gate_decision: 'drop' },
      { id: ids[3], rspamd_action: 'reject', gate_state: 'done', gate_decision: 'keep_normal' },
      { id: ids[4], rspamd_action: 'soft reject', gate_state: 'done', gate_decision: 'keep_normal' },
    ])
    try {
      const reader = new KyselyEmailInboundGateVerdictReader(db)
      expect(await reader.readMailLabels({ tenantId, authorizedMessageIds: [] })).toEqual(new Map())
      expect(queries).toHaveLength(0)
      expect([...(await reader.readMailLabels({ tenantId, authorizedMessageIds: ids }))]).toEqual([
        [ids[0], ['spam', 'drop']], [ids[1], ['spam', 'quarantine']], [ids[2], ['spam']],
        [ids[3], ['spam']], [ids[4], []],
      ])
      expect(queries).toHaveLength(1)
      expect(queries[0].parameters).toEqual([tenantId, ids])
      expect(queries[0].sql).toContain('m.id = ANY($2::uuid[])')
      expect(queries[0].sql).toContain('tenant_id = m.tenant_id AND email_id = m.id')
      expect(queries[0].sql).toContain('ORDER BY processed_at DESC, created_at DESC LIMIT 1')
    } finally { await db.destroy() }
  })
})

describe('inbound-email gate verdict as Atomic Unit admission reads it', () => {
  it('uses the same KEEP set as LLM enrichment (decision record D4, invariant 1)', () => {
    expect([...EMAIL_INBOUND_GATE_KEEP_DECISIONS]).toEqual([...ENRICHMENT_KEEP_GATE_DECISIONS])
  })

  it('admits only an explicit KEEP that is not bulk-banded', () => {
    for (const gateDecision of ['keep_low', 'keep_normal', 'keep_high']) {
      expect(classifyEmailInboundGateVerdict({ ...kept, gateDecision })).toBe('keep')
    }
    expect(classifyEmailInboundGateVerdict({ ...kept, bulkBand: 'bulk' })).toBe('bulk')
    expect(classifyEmailInboundGateVerdict({ ...kept, bulkBand: 'person' })).toBe('keep')
    expect(classifyEmailInboundGateVerdict({ ...kept, gateDecision: 'drop' })).toBe('drop')
    expect(classifyEmailInboundGateVerdict({ ...kept, gateDecision: 'drop', bulkBand: 'bulk' })).toBe(
      'drop'
    )
    expect(classifyEmailInboundGateVerdict({ ...kept, gateDecision: 'quarantine' })).toBe(
      'quarantine'
    )
    expect(classifyEmailInboundGateVerdict({ ...kept, gateDecision: 'review_fallback' })).toBe(
      'review_fallback'
    )
    // A decision this code does not know is never an admission.
    expect(classifyEmailInboundGateVerdict({ ...kept, gateDecision: 'keep_everything' })).toBe(
      'review_fallback'
    )
  })

  it('treats an unfinished gate as "not yet", even when an older decision exists', () => {
    expect(classifyEmailInboundGateVerdict({ ...kept, gateState: 'pending' })).toBe('pending')
    expect(classifyEmailInboundGateVerdict({ ...kept, gateDecision: null })).toBe('pending')
    expect(
      classifyEmailInboundGateVerdict({ ...kept, gateState: 'pending', gateDecision: null })
    ).toBe('pending')
  })

  it('does not apply to mail the gate does not judge', () => {
    expect(
      classifyEmailInboundGateVerdict({
        direction: 'outbound',
        gateState: 'pending',
        gateDecision: null,
        bulkBand: null,
      })
    ).toBe('not_applicable')
  })

  it('admits keep and not_applicable, nothing else', () => {
    expect(emailInboundGateAdmits('keep')).toBe(true)
    expect(emailInboundGateAdmits('not_applicable')).toBe(true)
    for (const verdict of ['pending', 'drop', 'quarantine', 'review_fallback', 'bulk'] as const) {
      expect(emailInboundGateAdmits(verdict)).toBe(false)
    }
  })
})


describe('stored admission for knowledge and assessment', () => {
  it.each([
    { admission: 'relevant', knowledge: true, assessment: 'keep' },
    { admission: 'unclear', knowledge: true, assessment: 'keep' },
    { admission: 'noise', knowledge: false, assessment: 'noise' },
    { admission: null, knowledge: null, assessment: 'pending' },
  ])('uses the same decision for both consumers with admission $admission', async ({ admission, knowledge, assessment }) => {
    const input = {
      tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      messageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    }
    const { db, queries } = createRecordingKysely(() => [{ admission }])
    const reader = new KyselyEmailInboundGateVerdictReader(db)
    try {
      expect(await reader.readKnowledgePrecheck(input)).toBe(knowledge)
      expect(await reader.read({ ...input, purpose: 'assessment' })).toBe(assessment)
      for (const query of queries) {
        expect(query.sql).toContain('public.email_index_classification')
        expect(query.sql).toContain('"mail_verdict"."tenant_id" = "m"."tenant_id"')
        expect(query.sql).toContain('"mail_verdict"."user_id" = "m"."user_id"')
        expect(query.sql).toContain('m.tenant_id = $1::uuid AND m.id = $2::uuid')
        expect(query.sql).toContain('m.deleted_at IS NULL')
        expect(query.sql).not.toContain('email_qualification')
        expect(query.parameters).toEqual([input.tenantId, input.messageId])
      }
    } finally {
      await db.destroy()
    }
  })

  it('does not admit a source that is deleted or invisible to the caller', async () => {
    const { db } = createRecordingKysely(() => [])
    const input = {
      tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      messageId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    }
    const reader = new KyselyEmailInboundGateVerdictReader(db)
    try {
      expect(await reader.readKnowledgePrecheck(input)).toBe(false)
      expect(await reader.read({ ...input, purpose: 'assessment' })).toBeUndefined()
    } finally {
      await db.destroy()
    }
  })
})
