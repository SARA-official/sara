import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import {
  createKyselyAudioPresentationJobStore,
  type AudioPresentationJobRow,
  type AudioPresentationJobState,
} from './audioPresentationJob'

const TENANT = '00000000-0000-4000-8000-00000000000a'
const USER = '00000000-0000-4000-8000-00000000000b'
const ASSET = '00000000-0000-4000-8000-0000000000a1'
const JOB = '00000000-0000-4000-8000-0000000000aa'
const NOW = new Date('2026-10-09T08:00:00.000Z')

const STATE = {
  schema: 'audio-presentation-job.v1',
  run: {
    generation: 1,
    attempts: 0,
    worker_id: null,
    lease_until: null,
    alive_at: null,
    waiting_for_slot: false,
  },
} as unknown as AudioPresentationJobState

const record = (overrides: Record<string, unknown> = {}) => ({
  id: JOB,
  tenant_id: TENANT,
  user_id: USER,
  entity_id: ASSET,
  status: 'transcribing',
  processed_items: 2,
  total_items: 7,
  error_message: null,
  metadata_json: STATE,
  created_at: NOW,
  updated_at: NOW,
  started_at: NOW,
  finished_at: null,
  ...overrides,
})

function scripted(rows: unknown[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return { rows: query.sql.toLowerCase().startsWith('select') ? rows : [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used here')
      },
    }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { store: createKyselyAudioPresentationJobStore(db), queries }
}

describe('audio presentation job store (ai_knowledge_job)', () => {
  it('stores a job as its own job type, keyed to the recording and the starter', async () => {
    const { store, queries } = scripted([])
    const row: AudioPresentationJobRow = {
      id: JOB,
      tenant_id: TENANT,
      user_id: USER,
      asset_id: ASSET,
      status: 'queued',
      segments_done: 0,
      segments_total: 0,
      error_message: null,
      state: STATE,
      created_at: NOW,
      updated_at: NOW,
      started_at: null,
      finished_at: null,
    }
    await store.insert(row)
    const insert = queries[0]!
    expect(insert.sql).toContain('insert into "ai_knowledge_job"')
    expect(insert.parameters).toEqual([
      JOB,
      TENANT,
      USER,
      'audio_presentation',
      'asset',
      ASSET,
      'queued',
      0,
      0,
      0,
      null,
      JSON.stringify(STATE),
      NOW,
      NOW,
      null,
      null,
    ])
  })

  it('looks up an artifact trace source by tenant, acting owner and exact artifact reference', async () => {
    const artifactRef = 'art_2kdxj3fmqh8n7bpzq4sw6v'
    const { store, queries } = scripted([
      record({ metadata_json: { ...STATE, artifact: { artifact_ref: artifactRef } } }),
    ])
    const rows = await store.listByArtifact(TENANT, USER, artifactRef)
    expect(rows).toHaveLength(1)
    expect(queries[0]!.sql).toContain("metadata_json #>> '{artifact,artifact_ref}'")
    expect(queries[0]!.sql).toContain('"tenant_id" = $2')
    expect(queries[0]!.sql).toContain('"user_id" = $3')
    expect(queries[0]!.parameters).toEqual([
      'audio_presentation',
      TENANT,
      USER,
      artifactRef,
    ])
  })

  it('stores pasted-text jobs under their own ledger entity type', async () => {
    const { store, queries } = scripted([])
    const textJobId = '00000000-0000-4000-8000-0000000000ab'
    const row: AudioPresentationJobRow = {
      id: textJobId,
      tenant_id: TENANT,
      user_id: USER,
      asset_id: textJobId,
      status: 'queued',
      segments_done: 0,
      segments_total: 0,
      error_message: null,
      state: {
        ...STATE,
        input: { source: { kind: 'text', name: 'Brief', text: 'Complete source text.' } },
      },
      created_at: NOW,
      updated_at: NOW,
      started_at: null,
      finished_at: null,
    }
    await store.insert(row)
    expect(queries[0]!.parameters.slice(3, 6)).toEqual([
      'audio_presentation',
      'audio_presentation_text',
      textJobId,
    ])
  })

  it('reads only its own job type, by tenant and id, and maps the ledger columns', async () => {
    const { store, queries } = scripted([record()])
    const row = await store.get(TENANT, JOB)
    expect(row).toMatchObject({
      id: JOB,
      user_id: USER,
      asset_id: ASSET,
      status: 'transcribing',
      segments_done: 2,
      segments_total: 7,
    })
    expect(queries[0]!.sql).toContain('"job_type" = $1')
    expect(queries[0]!.parameters).toEqual(['audio_presentation', TENANT, JOB])
  })

  it('does not hand out a ledger row that is not a job record of this schema', async () => {
    expect(
      await scripted([record({ metadata_json: { source: 'manual' } })]).store.get(TENANT, JOB)
    ).toBeNull()
    expect(await scripted([record({ user_id: null })]).store.get(TENANT, JOB)).toBeNull()
    // A driver that returns jsonb as text is read the same way.
    expect(
      await scripted([record({ metadata_json: JSON.stringify(STATE) })]).store.get(TENANT, JOB)
    ).not.toBeNull()
  })

  it('lists the jobs of a recording newest first, and the unfinished jobs oldest first', async () => {
    const forAsset = scripted([record()])
    await forAsset.store.listForAsset(TENANT, ASSET, 20)
    expect(forAsset.queries[0]!.sql).toContain('order by "created_at" desc')
    // entity_id is a text column: the recording id is compared as text.
    expect(forAsset.queries[0]!.parameters).toEqual([
      'audio_presentation',
      TENANT,
      'asset',
      ASSET,
      20,
    ])

    const active = scripted([record()])
    await active.store.listActive(50)
    expect(active.queries[0]!.sql).toContain('order by "created_at" asc')
    expect(active.queries[0]!.parameters).toEqual([
      'audio_presentation',
      'queued',
      'transcribing',
      'outlining',
      'rendering',
      50,
    ])

    const conversation = scripted([])
    await conversation.store.listForConversation(TENANT, '00000000-0000-4000-8000-0000000000c1')
    expect(conversation.queries[0]!.sql).toContain("metadata_json #>> '{origin,conversation_id}'")
    expect(conversation.queries[0]!.sql).toContain('order by "created_at" asc')
    expect(conversation.queries[0]!.sql).not.toContain('limit')
    expect(conversation.queries[0]!.parameters).toEqual([
      'audio_presentation',
      TENANT,
      '00000000-0000-4000-8000-0000000000c1',
    ])
  })

  it('changes a job under a row lock and moves the progress columns with it', async () => {
    const { store, queries } = scripted([record()])
    const later = new Date('2026-10-09T08:01:00.000Z')
    const result = await store.mutate(TENANT, JOB, (row) => ({
      segments_done: row.segments_done + 1,
      now: later,
    }))
    expect(result).toMatchObject({ changed: true, row: { segments_done: 3, segments_total: 7 } })
    const select = queries.find((query) => query.sql.startsWith('select'))!
    expect(select.sql).toContain('for update')
    const update = queries.find((query) => query.sql.startsWith('update'))!
    expect(update.sql).toContain('update "ai_knowledge_job"')
    expect(update.parameters).toEqual([
      'transcribing',
      43,
      3,
      7,
      null,
      JSON.stringify(STATE),
      NOW,
      null,
      later,
      TENANT,
      JOB,
      'audio_presentation',
    ])
  })

  it('keeps the outline requests of a job in a record of their own, appended under a lock', async () => {
    const first = scripted([])
    const entry = { purpose: 'outline', system: 'S', user: 'U', answer: '{}' }
    expect(
      await first.store.appendTrace({ tenantId: TENANT, userId: USER, jobId: JOB, entry, now: NOW })
    ).toBe(1)
    const select = first.queries.find((query) => query.sql.startsWith('select'))!
    expect(select.sql).toContain('for update')
    // entity_id is text: the job id is compared as text.
    expect(select.parameters).toEqual([
      'audio_presentation_trace',
      TENANT,
      'audio_presentation_job',
      JOB,
    ])
    const insert = first.queries.find((query) => query.sql.startsWith('insert'))!
    expect(insert.parameters).toEqual(
      expect.arrayContaining([
        TENANT,
        USER,
        'audio_presentation_trace',
        'audio_presentation_job',
        JOB,
        // A record, not work: no sweep and no knowledge job reader picks it up.
        'completed',
        JSON.stringify({ schema: 'audio-presentation-trace.v1', job_id: JOB, requests: [entry] }),
      ])
    )

    const stored = { schema: 'audio-presentation-trace.v1', job_id: JOB, requests: [entry] }
    const second = scripted([{ id: 'trace-row', metadata_json: stored }])
    expect(
      await second.store.appendTrace({
        tenantId: TENANT,
        userId: USER,
        jobId: JOB,
        entry: { purpose: 'repair' },
        now: NOW,
      })
    ).toBe(2)
    const update = second.queries.find((query) => query.sql.startsWith('update'))!
    expect(update.parameters).toEqual([
      JSON.stringify({ ...stored, requests: [entry, { purpose: 'repair' }] }),
      2,
      2,
      NOW,
      TENANT,
      'trace-row',
      'audio_presentation_trace',
    ])
    expect(await second.store.readTrace(TENANT, JOB)).toEqual(stored)
    expect(await scripted([]).store.readTrace(TENANT, JOB)).toBeNull()
  })

  it('writes nothing when the change declines, and answers null for a missing job', async () => {
    const declined = scripted([record()])
    expect(await declined.store.mutate(TENANT, JOB, () => null)).toMatchObject({ changed: false })
    expect(declined.queries.some((query) => query.sql.startsWith('update'))).toBe(false)
    expect(await scripted([]).store.mutate(TENANT, JOB, () => ({ now: NOW }))).toBeNull()
  })
})

describe('exact presentation source candidate query', () => {
  it('binds tenant, actor and literal full text and restricts unfinished text jobs without a limit', async () => {
    const { store, queries } = scripted([])
    await store.listUnfinishedForSource(TENANT, USER, { kind: 'text', text: "Full source. 'Other' sentence.", name: 'Source' })
    expect(queries[0]!.sql).toContain('"tenant_id" =')
    expect(queries[0]!.sql).toContain('"user_id" =')
    expect(queries[0]!.sql).toContain("metadata_json #>> '{input,source,text}'")
    expect(queries[0]!.sql).toContain('"status" in')
    expect(queries[0]!.sql).not.toContain('limit')
    expect(queries[0]!.parameters).toContain("Full source. 'Other' sentence.")
    expect(queries[0]!.parameters).toContain(TENANT)
    expect(queries[0]!.parameters).toContain(USER)
    await store.listUnfinishedForSource(TENANT, USER, { kind: 'document', asset_id: ASSET,
      asset_version_id: '20000000-0000-4000-8000-000000000001' })
    expect(queries[1]!.sql).toContain('"entity_id" =')
    expect(queries[1]!.sql).toContain("metadata_json #>> '{input,source,asset_version_id}'")
    expect(queries[1]!.parameters).toContain(ASSET)
    expect(queries[1]!.parameters).toContain('20000000-0000-4000-8000-000000000001')
    expect(queries[1]!.sql).not.toContain('limit')
  })
})
