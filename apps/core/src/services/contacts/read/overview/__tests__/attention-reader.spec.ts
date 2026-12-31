import type { FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'
import { ContactsV2OverviewSchema } from '@sara/contracts'
import type { AttentionCandidate } from '../../../attention/assessment'
import type { ContactWaitingService } from '../../../attention/ContactWaitingService'
import { W02ContactAttentionReader, type AttentionTaskSource } from '../attention-reader'

const TENANT = '00000000-0000-4000-8000-000000000001'
const PRINCIPAL = '00000000-0000-4000-8000-000000000011'
const CONTACT = '00000000-0000-4000-8000-000000000012'
const request = {} as FastifyRequest

type Assessment = Awaited<ReturnType<ContactWaitingService['read']>>['assessment']

function waitingService(assessment: Partial<Assessment>): ContactWaitingService {
  return {
    read: async () => ({
      scope: { tenantId: TENANT, principalId: PRINCIPAL, contactId: CONTACT },
      assessment: {
        value: null,
        quality: 'unknown',
        counts: { us: 0, them: 0, none: 0, unknown: 0 },
        bothSides: false,
        waitingSince: null,
        nextDueAt: null,
        reasonCode: null,
        evidenceRefs: [],
        source: null,
        policyVersion: 'contacts.waiting.v1',
        inputVersion: 'hash',
        perspective: { kind: 'user', actorRef: PRINCIPAL, accountScope: [] },
        ...assessment,
      },
    }),
  } as unknown as ContactWaitingService
}

const tasks = (
  candidates: readonly AttentionCandidate[],
  quality: 'complete' | 'unknown' = 'complete'
): AttentionTaskSource => ({ read: async () => ({ candidates, quality }) })

const dueTask = (overrides: Partial<AttentionCandidate> = {}): AttentionCandidate => ({
  id: 'task:aaaaaaaa-0000-4000-8000-000000000001',
  reason: 'due_task',
  priority: 10,
  ownerRef: PRINCIPAL,
  dueAt: '2026-03-10T09:00:00.000Z',
  createdAt: '2026-03-01T09:00:00.000Z',
  evidenceRefs: ['task:aaaaaaaa-0000-4000-8000-000000000001'],
  action: { type: 'open_task', target: 'task:aaaaaaaa-0000-4000-8000-000000000001' },
  lifecycle: 'open',
  scope: { tenantId: TENANT, contactId: CONTACT, principalId: PRINCIPAL },
  ...overrides,
})

const ruleWaiting: Partial<Assessment> = {
  value: 'us',
  quality: 'partial',
  counts: { us: 1, them: 0, none: 2, unknown: 1 },
  waitingSince: '2026-03-05T09:00:00.000Z',
  nextDueAt: '2026-03-10T23:00:00.000Z',
  reasonCode: 'rule_v1.inbound_request_overdue',
  evidenceRefs: ['email_message:m1', 'pattern:de.koennten_sie'],
  source: 'rule_v1',
}

describe('contact attention reader', () => {
  it('carries the rule reasoning: which rule, which message, since when, derived by whom', async () => {
    const reader = new W02ContactAttentionReader(waitingService(ruleWaiting), tasks([]))
    const result = await reader.read(request, CONTACT)
    const item = result.data?.[0]
    expect(item).toMatchObject({
      code: 'waiting_for_us',
      derivedBy: 'rule_v1',
      reasonCode: 'rule_v1.inbound_request_overdue',
      waitingSince: '2026-03-05T09:00:00.000Z',
      dueAt: '2026-03-10T23:00:00.000Z',
      ownerRef: PRINCIPAL,
    })
    expect(item?.sourceRefs).toEqual(['email_message:m1', 'pattern:de.koennten_sie'])
  })

  it('says a manual assessment is a manual assessment', async () => {
    const reader = new W02ContactAttentionReader(
      waitingService({ ...ruleWaiting, source: 'manual', quality: 'complete' }),
      tasks([])
    )
    const result = await reader.read(request, CONTACT)
    expect(result.data?.[0]?.derivedBy).toBe('manual')
  })

  it('adds the principal own due task to what needs them', async () => {
    const reader = new W02ContactAttentionReader(
      waitingService({ value: 'none', quality: 'complete' }),
      tasks([dueTask()])
    )
    const result = await reader.read(request, CONTACT)
    expect(result.quality).toBe('complete')
    expect(result.data).toHaveLength(1)
    expect(result.data?.[0]).toMatchObject({
      code: 'due_task',
      derivedBy: 'canonical',
      reasonCode: 'task_due',
      dueAt: '2026-03-10T09:00:00.000Z',
    })
    expect(result.data?.[0]?.action?.href).toBe('/tasks/aaaaaaaa-0000-4000-8000-000000000001')
  })

  it('never shows somebody else task, and never an undated one', async () => {
    const reader = new W02ContactAttentionReader(
      waitingService({ value: 'none', quality: 'complete' }),
      tasks([
        dueTask({ id: 'task:foreign', ownerRef: 'someone-else' }),
        dueTask({ id: 'task:undated', dueAt: null }),
      ])
    )
    expect((await reader.read(request, CONTACT)).data).toHaveLength(0)
  })

  it('stays unknown while the waiting source is unknown, so an empty card is never a zero', async () => {
    const reader = new W02ContactAttentionReader(
      waitingService({ value: null, quality: 'unknown', reasonCode: 'source_incomplete' }),
      tasks([])
    )
    const result = await reader.read(request, CONTACT)
    expect(result.quality).toBe('unknown')
    expect(result.reasonCodes).toContain('source_incomplete')
    expect(result.data).toHaveLength(0)
  })

  it('stays unknown when the task source cannot be read, even with a complete waiting state', async () => {
    const reader = new W02ContactAttentionReader(
      waitingService({ value: 'none', quality: 'complete' }),
      tasks([], 'unknown')
    )
    const result = await reader.read(request, CONTACT)
    expect(result.quality).toBe('unknown')
    expect(result.reasonCodes).toContain('task_source_unavailable')
  })

  it('produces attention items the overview contract accepts', async () => {
    const reader = new W02ContactAttentionReader(waitingService(ruleWaiting), tasks([dueTask()]))
    const result = await reader.read(request, CONTACT)
    const parsed = ContactsV2OverviewSchema.safeParse({
      contact_id: CONTACT,
      summary: null,
      attention_items: (result.data ?? []).map((item) => ({
        id: item.id,
        code: item.code,
        evidence_href: item.evidenceHref,
        owner_ref: item.ownerRef,
        action: item.action
          ? { code: item.action.code, target_ref: item.action.targetRef, href: item.action.href }
          : null,
        derived_by: item.derivedBy,
        reason_code: item.reasonCode,
        waiting_since: item.waitingSince,
        due_at: item.dueAt,
        source_refs: [...(item.sourceRefs ?? [])],
      })),
      ready_items: [],
      traffic: {
        inbound: { value: null, relation: 'unknown' },
        outbound: { value: null, relation: 'unknown' },
      },
      quick_facts: [],
      previews: [],
    })
    expect(parsed.success).toBe(true)
  })
})
