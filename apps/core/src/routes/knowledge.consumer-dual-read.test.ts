import type { FastifyReply, FastifyRequest } from 'fastify'
import Fastify from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AtomicUnitKnowledgeConsumerDualReadService,
  AtomicUnitKnowledgeShadowMetricLogger,
  MemoizedAtomicUnitProjectionWriterControlReader,
  type AtomicUnitKnowledgeDualReadOutcome,
  type AtomicUnitKnowledgeDualReadRequest,
  type AtomicUnitKnowledgeShadowObserver,
} from '../services/atomic-units/AtomicUnitKnowledgeConsumerDualReadService'
import type { AtomicUnitProjectionWriterControl } from '../services/atomic-units/AtomicUnitProjectionContracts'

const tenantId = '00000000-0000-4000-8000-000000000001'
const contactId = '217d8c59-af35-4e42-945c-3f8fbfe2bb40'
const recordId = '0f2f2b3a-1c65-4a0e-9c7c-6f6c2a6f9a11'

const state = vi.hoisted(() => ({
  primaryEntityType: 'contact',
  entityRecordCount: 1,
}))

vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requireAuth: async (request: FastifyRequest, _reply: FastifyReply) => {
    const header = request.headers['x-test-tenant-id']
    if (typeof header !== 'string' || !header.trim()) return
    request.tenantId = header
    request.user = {
      id: '10000000-0000-4000-8000-000000000002',
      email: 'test@example.invalid',
      tenant_id: header,
    }
  },
}))

vi.mock('../services/KnowledgeRecordService', () => {
  const row = (index = 0) => ({
    id: index === 0 ? recordId : `${recordId.slice(0, -1)}${index}`,
    tenant_id: tenantId,
    record_type: 'contact_rollup',
    generation_mode: 'auto',
    primary_entity_type: state.primaryEntityType,
    primary_entity_id: contactId,
    title: 'Contact rollup',
    summary_short: 'Works with the team on the migration.',
    summary_long: 'Works with the team on the migration.\nPrefers email over calls.',
    status_text: 'Active correspondent.',
    facts_json: JSON.stringify(['Prefers email over calls.']),
    decisions_json: JSON.stringify([]),
    action_items_json: JSON.stringify([]),
    risks_json: JSON.stringify([]),
    opportunities_json: JSON.stringify([]),
    entity_refs_json: JSON.stringify([]),
    metadata_json: { generation_strategy: 'contact_rollup_v1' },
    language: 'en',
    is_current: true,
  })
  return {
    KnowledgeRecordService: class {
      async getCurrentByEntity() {
        return Array.from({ length: state.entityRecordCount }, (_value, index) => row(index))
      }
      async getById() {
        return row()
      }
      async getLinks() {
        return []
      }
      async getEvidence() {
        return []
      }
    },
  }
})

import { knowledgeRoutes } from './knowledge'

function observerStub() {
  const observe = vi.fn(
    async (
      _request: Readonly<AtomicUnitKnowledgeDualReadRequest>
    ): Promise<AtomicUnitKnowledgeDualReadOutcome> => ({
      shadow_executed: false,
      stage: 'legacy_primary',
      skipped_reason: 'STAGE_NOT_SHADOW',
      metric: null,
      metric_error: null,
    })
  )
  const observer: AtomicUnitKnowledgeShadowObserver = { observe }
  return { observer, observe }
}

async function respond(
  observer: AtomicUnitKnowledgeShadowObserver | null,
  url: string
): Promise<{ statusCode: number; body: string }> {
  const app = Fastify()
  await app.register(knowledgeRoutes, { atomicUnitShadowObserver: observer })
  const result = await app.inject({
    method: 'GET',
    url,
    headers: { 'x-test-tenant-id': tenantId },
  })
  await app.close()
  return { statusCode: result.statusCode, body: result.body }
}

const entityUrl = `/api/knowledge/entity/contact/${contactId}`
const recordUrl = `/api/knowledge/records/${recordId}`

function control(
  stage: AtomicUnitProjectionWriterControl['stage']
): AtomicUnitProjectionWriterControl {
  return {
    objectFamily: 'contact',
    capabilityId: 'atomic-units.compatibility.contact',
    capabilityVersion: '1.0.0',
    stage,
    decisionId: '44444444-4444-4444-8444-444444444444',
    decisionRevision: '7',
    controlVersion: 4,
  }
}

function wiredService(stage: AtomicUnitProjectionWriterControl['stage']) {
  const info = vi.fn()
  const loadCurrent = vi.fn(async () => null)
  const getControl = vi.fn(async () => control(stage))
  const service = new AtomicUnitKnowledgeConsumerDualReadService(
    new MemoizedAtomicUnitProjectionWriterControlReader({ getControl }),
    { loadCurrent },
    new AtomicUnitKnowledgeShadowMetricLogger({ info }),
    (record) => record
  )
  return { service, info, loadCurrent, getControl }
}

describe('AU6 shadow observation on the two knowledge record routes', () => {
  beforeEach(() => {
    state.primaryEntityType = 'contact'
    state.entityRecordCount = 1
  })

  it.each([entityUrl, recordUrl])(
    'returns the legacy payload byte-identically with and without the observer: %s',
    async (url) => {
      const observer = observerStub()

      const withoutObserver = await respond(null, url)
      const withObserver = await respond(observer.observer, url)

      expect(withObserver.statusCode).toBe(200)
      expect(withObserver.body).toBe(withoutObserver.body)
      expect(observer.observe).toHaveBeenCalledTimes(1)
    }
  )

  it('hands the observer the contact family and the presented legacy record', async () => {
    const observer = observerStub()

    await respond(observer.observer, entityUrl)

    const request = observer.observe.mock.calls[0][0] as AtomicUnitKnowledgeDualReadRequest
    expect(request.consumer).toBe('knowledge.entity')
    expect(request.tenant_id).toBe(tenantId)
    expect(request.object_family).toBe('contact')
    expect(request.primary_entity_id).toBe(contactId)
    expect(request.legacy_record.facts).toEqual(['Prefers email over calls.'])
  })

  it('names the single-record route separately so the two consumers stay distinguishable', async () => {
    const observer = observerStub()

    await respond(observer.observer, recordUrl)

    const request = observer.observe.mock.calls[0][0] as AtomicUnitKnowledgeDualReadRequest
    expect(request.consumer).toBe('knowledge.record')
    expect(request.object_family).toBe('contact')
  })

  it.each([entityUrl, recordUrl])(
    'still answers 200 with the same payload when the observer throws: %s',
    async (url) => {
      const clean = await respond(null, url)
      const broken = await respond(
        { observe: async () => Promise.reject(new Error('observer exploded')) },
        url
      )

      expect(broken.statusCode).toBe(200)
      expect(broken.body).toBe(clean.body)
    }
  )

  it('emits nothing and reads no projection at legacy_primary', async () => {
    const { service, info, loadCurrent } = wiredService('legacy_primary')

    const result = await respond(service, entityUrl)
    const clean = await respond(null, entityUrl)

    expect(result.body).toBe(clean.body)
    expect(loadCurrent).not.toHaveBeenCalled()
    expect(info).not.toHaveBeenCalled()
  })

  it('emits one greppable shadow-diff line at shadow while still returning the legacy record', async () => {
    const { service, info, loadCurrent } = wiredService('shadow')

    const result = await respond(service, entityUrl)
    const clean = await respond(null, entityUrl)

    expect(result.body).toBe(clean.body)
    expect(loadCurrent).toHaveBeenCalledTimes(1)
    expect(info).toHaveBeenCalledTimes(1)
    const [fields] = info.mock.calls[0]
    expect(fields.event).toBe('atomic_unit_knowledge_shadow_diff')
    expect(fields.consumer).toBe('knowledge.entity')
    expect(fields.writer_control_stage).toBe('shadow')
    expect(fields.atomic_status).toBe('absent')
    expect(fields.legacy_only_count).toBeGreaterThan(0)
  })

  it('leaves a family outside the slice alone even at shadow', async () => {
    state.primaryEntityType = 'initiative'
    const { service, info, loadCurrent } = wiredService('shadow')

    await respond(service, recordUrl)

    expect(loadCurrent).not.toHaveBeenCalled()
    expect(info).not.toHaveBeenCalled()
  })

  it('costs one writer-control read for a multi-record entity, not one per record', async () => {
    state.entityRecordCount = 3
    const { service, info, getControl, loadCurrent } = wiredService('shadow')

    const result = await respond(service, entityUrl)
    const clean = await respond(null, entityUrl)

    expect(result.body).toBe(clean.body)
    expect(info).toHaveBeenCalledTimes(3)
    expect(loadCurrent).toHaveBeenCalledTimes(3)
    expect(getControl).toHaveBeenCalledTimes(1)
  })

  it('reads the writer control once across both routes at legacy_primary', async () => {
    state.entityRecordCount = 2
    const { service, getControl, info } = wiredService('legacy_primary')

    const app = Fastify()
    await app.register(knowledgeRoutes, { atomicUnitShadowObserver: service })
    for (const url of [entityUrl, recordUrl, entityUrl]) {
      const result = await app.inject({
        method: 'GET',
        url,
        headers: { 'x-test-tenant-id': tenantId },
      })
      expect(result.statusCode).toBe(200)
    }
    await app.close()

    expect(getControl).toHaveBeenCalledTimes(1)
    expect(info).not.toHaveBeenCalled()
  })
})
