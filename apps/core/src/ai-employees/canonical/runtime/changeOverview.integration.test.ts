// The overview of what is new, against the real evidence gate and row security.
import { createHash, randomUUID } from 'node:crypto'
import { Kysely, PostgresDialect, sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase, getDatabase } from '../../../config/database-runtime'
import { SARA_OWNER_TENANT_ID as tenantId } from '../../../config/ownerTenant'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { directReadEvidence } from '../sdk/readEvidence'
import { type ChangeOverview, dayRest, unlisted } from './changeOverview'
import { changeOverviewMarkdown } from './changeOverviewMarkdown'
import { createChatKnowledgeReader } from './chatKnowledge'
import { recheckDevelopment } from './knowledgePage'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'

const url = process.env.SARA_TEST_ADMIN_DATABASE_URL
const wireQuery = pg.Client.prototype.query as (...args: any[]) => any
let statements = 0
pg.Client.prototype.query = function (this: any, ...args: any[]) { statements++; return wireQuery.apply(this, args) } as any
const admin = url ? new Kysely<any>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) }) : null
const exec = (query: ReturnType<typeof sql>) => query.execute(admin!)
const [owner, foreignTenant, subject, subjectObject] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string]
const window = { from: '2026-12-10T00:00:00Z', to: '2026-12-21T00:00:00Z' }

async function unit(text: string, at: string, over: { stored?: string; isTest?: boolean; replacedBy?: string; kind?: string; author?: string; tenant?: string
  label?: string; issue?: string; targets?: string[]; id?: string } = {}) {
  const [made, source, sourceObject, event] = Array.from({ length: 4 }, () => randomUUID()) as [string, string, string, string]
  const id = over.id ?? made
  const hash = createHash('sha256').update(id).digest(), tenant = over.tenant ?? tenantId, stored = over.stored ?? at
  const qualifiers = { schema_id: 'dev.v1', fields: { event_id: event, kind: over.kind ?? 'note', author: over.author ?? 'mcp', author_kind: 'agent', is_test: over.isTest === true,
    ...(over.label ? { issue_id: over.issue ?? event, supersedes_unit_ids: over.targets } : {}) } }
  await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_external_id)
    VALUES (${source}::uuid,${tenant}::uuid,'dev_ledger_event',${sourceObject}::uuid,${hash.toString('hex')},${event})`)
  await exec(sql`INSERT INTO atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,
      value_type,value_json,qualifier_schema_version,qualifiers_json,observed_at,created_at,semantic_fingerprint,canonical_meaning_hash,
      fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class)
    VALUES (${id}::uuid,${tenant}::uuid,${subject}::uuid,${subject}::uuid,'observation',${over.label ?? 'dev.finding'},1,'string',${JSON.stringify({ type: 'string', value: text })}::jsonb,1,
      ${JSON.stringify(qualifiers)}::jsonb,${at}::timestamptz,${stored}::timestamptz,${hash},${hash},1,'test',gen_random_uuid(),gen_random_uuid(),'internal','tenant_memory')`)
  await exec(sql`INSERT INTO atomic_unit_assessment(tenant_id,unit_id,support_state,confirmation_state,resolved_authority_class,confidence_kind,
      source_set_hash,evidence_set_hash,authority_policy_version,label_policy_version,assessor_kind,assessor_version,assessment_operation_id)
    VALUES (${tenant}::uuid,${id}::uuid,'supported','unreviewed','source_explicit','deterministic',${hash},${hash},'1','1','test','1',gen_random_uuid())`)
  // Their triggers keep the set of entries with a blocked reference, which the policy of a set read uses.
  await exec(sql`SET session_replication_role=origin`)
  await exec(sql`INSERT INTO atomic_unit_evidence(tenant_id,unit_id,evidence_object_ref_id,source_version,source_hash,locator_type,locator_json,
      evidence_role,visibility_scope,sensitivity,trust_tier,observed_at,canonical_address_hash,origin_operation_id)
    VALUES (${tenant}::uuid,${id}::uuid,${source}::uuid,'1',${hash},'whole_object','{}','supporting','tenant','internal','source_explicit',
      ${at}::timestamptz,${hash},gen_random_uuid())`)
  await exec(sql`INSERT INTO atomic_unit_derivation_source(tenant_id,unit_id,source_object_ref_id,source_version,source_hash,consumption_role,
      observed_at,sensitivity,origin_operation_id,canonical_address_hash)
    VALUES (${tenant}::uuid,${id}::uuid,${source}::uuid,'1',${hash},'origin',${at}::timestamptz,'internal',gen_random_uuid(),${hash})`)
  await exec(sql`SET session_replication_role=replica`)
  const move = (sequence: number, from: string, to: string, type: string, by: string | null) => exec(sql`INSERT INTO atomic_unit_transition(tenant_id,unit_id,unit_sequence,
      previous_state,next_state,transition_type,reason_code,actor_type,transition_operation_id,transaction_at,effective_at,superseding_unit_id)
    VALUES (${tenant}::uuid,${id}::uuid,${sequence},${from},${to},${type},'TEST','system',gen_random_uuid(),${stored}::timestamptz,${stored}::timestamptz,${by}::uuid)`)
  await move(1, 'inactive', 'active', 'created', null)
  if (over.replacedBy) await move(2, 'active', 'superseded', 'superseded', over.replacedBy)
  // Unlike an observation, a reported issue or fix holds only as the current entry of its subject.
  else if (over.label) await exec(sql`INSERT INTO atomic_unit_head(tenant_id,subject_object_ref_id,primary_scope_object_ref_id,label_key,label_semantic_major_version,
      cardinality_key,head_key_hash,current_unit_id,current_assessment_id,exposure_state,head_version,winning_operation_id)
    SELECT tenant_id,${subject}::uuid,${subject}::uuid,${over.label},1,${event},${hash},unit_id,id,'active',1,gen_random_uuid()
    FROM atomic_unit_assessment WHERE tenant_id=${tenant}::uuid AND unit_id=${id}::uuid`)
  return { id, ref: 'atomic_unit:' + id, source, event }
}

const asOwner = <T>(work: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId, userId: owner, tenantRole: 'user', isPlatformAdmin: false }, work)
const read = (dateRange = window, page: { requestedCount?: number; cursor?: string } = {}) => asOwner(() => createChatKnowledgeReader(getDatabase(), { tenantId, actorId: owner, runId: 'run', userText: 'What is new?' },
  (() => { throw new Error('no search') }) as never)({ domain: 'current_state', readMode: 'changes_digest', stores: ['development'], tenantId, userId: owner,
  answerContract: 'list', count: 25, dateRange, ...page } as never, async () => { throw new Error('no store reader') }))
type Page = Awaited<ReturnType<typeof read>>
const open = (recordRef: string) => asOwner(() => createChatKnowledgeReader(getDatabase(), { tenantId, actorId: owner, runId: 'run', userText: 'What is new?' },
  (() => { throw new Error('no search') }) as never)({ domain: 'knowledge', readMode: 'object', recordRef, tenantId, userId: owner, answerContract: 'fact', count: 3 } as never,
  async () => { throw new Error('store reader') }))
const admitted = (page: Page) => asOwner(() => recheckDevelopment(getDatabase(), { tenantId, userId: owner, workspace: TENANT_WORKSPACE_KEY },
  directReadEvidence(JSON.stringify({ result: { records: page.records, provenance: { source_refs: page.meta.source_refs }, read_adapter_meta: page.meta } }))!.sourceRefs))
const refs = (page: Page) => page.records.map(row => row.ref)
const overview = (page: Page) => page.meta.change_overview as ChangeOverview
const total = (page: Page) => overview(page).days.reduce((sum, day) => sum + day.counts.reduce((n, row) => n + row.count, 0), 0)
const line = (n: number) => 'Statement number ' + n + ' describes one change of the reader in enough words to stand alone on a line.'

describe.skipIf(!url)('what is new in development, on the real gates', () => {
  let newest: Awaited<ReturnType<typeof unit>>, late: typeof newest, correction: typeof newest, wrong: typeof newest, first: typeof newest
  const replica = async <T>(work: () => Promise<T>) => {
    await exec(sql`SET session_replication_role=replica`)
    try { return await work() } finally { await exec(sql`SET session_replication_role=origin`) }
  }
  beforeAll(async () => {
    process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID = owner
    await exec(sql`SELECT set_config('app.is_platform_admin','true',false), set_config('app.tenant_id',${tenantId},false)`)
    await exec(sql`INSERT INTO tenant(id,name,status,settings) VALUES (${tenantId}::uuid,'Overview owner','active','{}'),(${foreignTenant}::uuid,'Overview other','active','{}') ON CONFLICT DO NOTHING`)
    await replica(async () => {
      await exec(sql`INSERT INTO object_ref(id,tenant_id,object_type,object_id,source_hash,source_external_id) VALUES (${subject}::uuid,${tenantId}::uuid,'dev_topic',${subjectObject}::uuid,'s','Allgemein')`)
      newest = await unit(line(1), '2026-12-20T08:00:00Z')
      correction = await unit(line(2), '2026-12-19T08:00:00Z')
      wrong = await unit(line(3), '2026-12-19T07:00:00Z', { replacedBy: correction.id })
      first = await unit(line(4), '2026-12-18T07:00:00Z', { replacedBy: wrong.id })
      late = await unit(line(5), '2026-12-17T08:00:00Z', { stored: '2026-12-20T09:00:00Z' })
      await unit(line(6), '2026-12-01T08:00:00Z', { stored: '2026-12-20T10:00:00Z' })
      await unit(line(7), '2026-12-20T07:00:00Z', { isTest: true })
      await unit(line(8), '2026-12-20T07:00:00Z', { kind: 'attempt' })
      await unit(line(9), '2026-12-20T07:00:00Z', { tenant: foreignTenant })
      const hidden = await unit(line(10), '2026-12-20T07:00:00Z')
      await exec(sql`INSERT INTO atomic_unit_sara_hidden_v1(tenant_id,workspace_key,unit_id,reason) VALUES (${tenantId}::uuid,${TENANT_WORKSPACE_KEY}::uuid,${hidden.id}::uuid,'test')`)
    })
  })
  afterAll(async () => { pg.Client.prototype.query = wireQuery as any; await admin?.destroy(); await closeDatabase() })

  it('binds the database cut and discloses a late commit even when a withdrawal keeps the count equal', async () => {
    const span = { from: '2026-09-10T00:00:00Z', to: '2026-09-11T00:00:00Z' }
    const at = (n: number) => '2026-09-10T08:00:0' + n + 'Z'
    const [one, two, three, four] = await replica(async () =>
      [await unit(line(401), at(1)), await unit(line(402), at(2)), await unit(line(403), at(3)), await unit(line(404), at(4))] as const)
    // The test writer has one connection. The owner reader uses its own RLS-scoped pool.
    await exec(sql`BEGIN`)
    let firstPage: Page, inserted: typeof one
    try {
      inserted = await replica(() => unit(line(405), '2026-09-10T08:00:02.500000Z'))
      firstPage = await read(span, { requestedCount: 2 })
      await exec(sql`COMMIT`)
    } catch (error) {
      await exec(sql`ROLLBACK`)
      throw error
    }
    expect(refs(firstPage)).toEqual([four.ref, three.ref])
    expect(overview(firstPage).timing).toMatchObject({ cut: expect.stringMatching(/Z$/), observed: span, pending: null })
    await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${two.source}::uuid`)
    const second = await read(span, { requestedCount: 2, cursor: firstPage.meta.continuation.token! })
    expect(refs(second)).toEqual([inserted.ref, one.ref])
    expect(overview(second)).toMatchObject({ timing: overview(firstPage).timing, changed: true })
    expect(second.meta.coverage).toMatchObject({ has_more: false, complete_for_request: false, status: 'partial' })
    const fresh = await read(span)
    expect(refs(fresh)).toEqual([four.ref, three.ref, inserted.ref, one.ref])
    expect(overview(fresh).changed).toBe(false)
  })

  it('orders by the event, puts a chain of replaced entries under the one that holds and counts the rest', async () => {
    const page = await read()
    expect(refs(page)).toEqual([newest.ref, correction.ref, late.ref])
    expect((page.records[1]!.replaced as { ref: string }[]).map(row => row.ref).sort()).toEqual([wrong.ref, first.ref].sort())
    expect(overview(page).earlier).toEqual({ count: 1, from: '2026-12-01', to: '2026-12-01' })
    expect(overview(page).days.map(day => [day.day, day.shown, day.replaced, day.workLog])).toEqual([
      ['2026-12-20', 1, 0, [{ kind: 'attempt', count: 1 }]], ['2026-12-19', 1, 1, []], ['2026-12-18', 0, 1, []], ['2026-12-17', 1, 0, []]])
    expect(total(page)).toBe(3)
    expect(page.meta.continuation.token).toBeNull()
  })

  it.each([['NoAI', sql`no_ai_usage=true`, sql`no_ai_usage=false`], ['deletion', sql`deleted_at=now()`, sql`deleted_at=NULL`]] as const)(
    'neither lists nor counts an entry after %s of its source, and refuses the page that had shown it', async (_, withdraw, restore) => {
      const page = await read()
      const evidence = directReadEvidence(JSON.stringify({ result: { records: page.records, provenance: { source_refs: page.meta.source_refs }, read_adapter_meta: page.meta } }))!.sourceRefs
      const check = () => asOwner(() => recheckDevelopment(getDatabase(), { tenantId, userId: owner, workspace: TENANT_WORKSPACE_KEY }, evidence))
      expect(evidence).toHaveLength(5)
      expect(await check()).toBe(true)
      for (const { source, ref } of [newest, first]) {
        // With triggers, as in the product: one of them records the uses of a reference that becomes blocked.
        await exec(sql`UPDATE object_ref SET ${withdraw} WHERE id=${source}::uuid`)
        try {
          const after = await read()
          expect(JSON.stringify(after.records)).not.toContain(ref)
          expect(await check()).toBe(false)
          if (ref === newest.ref) expect(total(after)).toBe(2)
        } finally { await exec(sql`UPDATE object_ref SET ${restore} WHERE id=${source}::uuid`) }
      }
      expect(await check()).toBe(true)
    })

  it('shows a text rewritten twice and a solved issue under what holds, opens each from the start, and every day adds up', async () => {
    const at = (day: number, hour: number) => '2026-11-0' + day + 'T0' + hour + ':00:00Z', label = 'dev.issue'
    const made = await replica(async () => {
      // Each version only names the next one. None of them says that it resolves the one before.
      const third = await unit(line(201), at(5, 9), { label, kind: 'fix', issue: 'rewritten' })
      const second = await unit(line(202), at(5, 8), { label, kind: 'fix', issue: 'rewritten', replacedBy: third.id })
      const oldest = await unit(line(203), at(4, 7), { label, kind: 'fix', issue: 'rewritten', replacedBy: second.id })
      const fixed = { id: randomUUID() }, issue = await unit(line(204), at(4, 8), { label, kind: 'issue', replacedBy: fixed.id })
      const fix = await unit(line(205), at(5, 7), { label, kind: 'fix', issue: issue.event, targets: [issue.id], id: fixed.id })
      await unit(line(206), at(4, 6), { kind: 'attempt' })
      return { third, second, oldest, issue, fix }
    })
    const span = { from: '2026-11-01T00:00:00Z', to: '2026-11-10T00:00:00Z' }, page = await read(span)
    const under = (row: Page['records'][number]) => ((row.replaced ?? []) as { ref: string; observed_at: string }[])
    expect(refs(page)).toEqual([made.third.ref, made.fix.ref])
    expect(page.records.map(row => under(row).map(old => old.ref).sort())).toEqual([[made.second.ref, made.oldest.ref].sort(), [made.issue.ref]])
    // The stock comes from the table itself, the lines from the page.
    const { rows } = await exec(sql`SELECT to_char(observed_at AT TIME ZONE 'Europe/Vienna','YYYY-MM-DD') AS day, count(*)::int AS n FROM atomic_unit
      WHERE tenant_id=${tenantId}::uuid AND observed_at >= ${span.from}::timestamptz AND observed_at < ${span.to}::timestamptz GROUP BY 1 ORDER BY 1 DESC`) as { rows: { day: string; n: number }[] }
    const printed = page.records.flatMap(row => [String(row.observed_at), ...under(row).map(old => old.observed_at)]).map(value => new Date(value).toISOString().slice(0, 10))
    expect(overview(page).days.map(day => ({ day: day.day, n: printed.filter(value => value === day.day).length + unlisted(day) +
      day.workLog.reduce((sum, row) => sum + row.count, 0) + day.replaced - day.quoted + day.withdrawn + day.unreleased }))).toEqual(rows)
    expect(rows).toEqual([{ day: '2026-11-05', n: 3 }, { day: '2026-11-04', n: 3 }])
    expect(overview(page).days.map(dayRest)).toEqual(['', 'work log: 1 attempt'])
    for (const [ref, holds] of [[made.oldest.ref, made.third.ref], [made.second.ref, made.third.ref], [made.issue.ref, made.fix.ref]] as const) {
      const opened = await open(ref)
      expect(refs(opened)).toEqual([holds, ref])
      expect(opened.records.map(row => row.development_state)).toEqual(['resolution_reported', 'superseded'])
      expect(await admitted(opened)).toBe(true)
    }
    expect(await admitted(page)).toBe(true)
    // Without a readable end of the chain the old entry never claims that the one that holds is there.
    await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${made.third.source}::uuid`)
    const alone = await open(made.oldest.ref)
    expect(refs(alone)).toEqual([made.oldest.ref])
    expect(JSON.stringify(alone.meta)).toContain('cannot be shown here')
    expect(await admitted(page)).toBe(false)
  })

  it('opens a listed entry and a replaced one with the entry that holds, and both pass the check before the answer', async () => {
    for (const [ref, expected, state] of [[newest.ref, [newest.ref], ['observation']], [wrong.ref, [correction.ref, wrong.ref], ['observation', 'superseded']]] as const) {
      const page = await open(ref)
      expect(refs(page)).toEqual(expected)
      expect(page.records.map(row => row.development_state)).toEqual(state)
      expect(await admitted(page)).toBe(true)
    }
    await expect(open('atomic_unit:' + randomUUID())).rejects.toThrow('store reader')
  })

  it('needs the same number of statements for many entries', async () => {
    statements = 0
    await read()
    const few = statements
    await replica(async () => { for (let n = 0; n < 40; n++) await unit(line(100 + n), '2026-12-20T1' + (n % 9) + ':00:00Z') })
    statements = 0
    const page = await read()
    expect(page.records).toHaveLength(43)
    expect(statements).toBe(few)
  })

  it('names the release by who wrote it and what it replaced, whatever its words are, and says nothing where it finds none', async () => {
    const publish = { author: 'regression-net' }, day = (n: number) => '2026-10-0' + n + 'T08:00:00Z'
    const [live, middle, earlier, oldest] = await replica(async () => {
      const second = await unit('Freier Wortlaut: Der Chat läuft auf dem neuen Stand.\nZweite Zeile.', day(3), publish)
      const middle = await unit('Ein anderer Anfang vom Tag davor.', day(2), { ...publish, replacedBy: second.id })
      const earlier = await unit('Another version.', '2026-10-01T08:00:45Z', { ...publish, replacedBy: middle.id })
      const oldest = await unit('First version.', day(1), { ...publish, replacedBy: earlier.id })
      // Later, but neither of them continues the chain of the publish tool.
      await unit(line(301), day(4), publish)
      const other = await unit(line(302), day(5))
      await unit(line(303), day(4), { replacedBy: other.id })
      return [second, middle, earlier, oldest] as const
    })
    const page = await read({ from: '2026-10-01T00:00:00Z', to: '2026-10-09T00:00:00Z' })
    expect(overview(page).release).toBe(live!.ref)
    expect(page.records[0]).toMatchObject({ ref: live!.ref, value: expect.stringContaining('Zweite Zeile.') })
    const shown = changeOverviewMarkdown({ records: page.records, provenance: { source_refs: page.meta.source_refs }, read_adapter_meta: page.meta })!
    expect(shown).toContain('Release note dated 2026-10-03 10:00:00 Vienna, current release note in the visible chain')
    expect(shown).toContain('historical, replaced by this entry:')
    expect(page.records[0]?.replaced).toEqual(expect.arrayContaining([
      expect.objectContaining({ ref: oldest.ref, successor: earlier.ref }),
      expect.objectContaining({ ref: earlier.ref, successor: middle.ref }),
      expect.objectContaining({ ref: middle.ref, successor: live.ref }),
    ]))
    expect(shown).toContain('direct successor noted 2026-10-01 10:00:45 Vienna')
    expect(shown).toContain('direct successor noted 2026-10-02 10:00:00 Vienna')
    expect(shown).toContain('direct successor noted 2026-10-03 10:00:00 Vienna')
    expect(shown).not.toMatch(/full text/i)
    expect(await admitted(page)).toBe(true)
    await exec(sql`UPDATE object_ref SET no_ai_usage=true WHERE id=${middle.source}::uuid`)
    try {
      expect(await admitted(page)).toBe(false)
      const remaining = await read({ from: '2026-10-01T00:00:00Z', to: '2026-10-09T00:00:00Z' })
      // RLS hides both edges touching the revoked version. The earlier note
      // now heads the visible chain. The later observation remains separate.
      expect(JSON.stringify(remaining)).not.toContain(middle.ref)
      expect(overview(remaining).release).toBe(earlier.ref)
      expect(remaining.records[0]).toMatchObject({ ref: earlier.ref, value: 'Another version.',
        replaced: [{ ref: oldest.ref, successor: earlier.ref, value: 'First version.' }] })
      expect(remaining.records.find(row => row.ref === live.ref)).toMatchObject({ development_state: 'observation' })
      expect(await admitted(remaining)).toBe(true)
      const visible = changeOverviewMarkdown({ records: remaining.records,
        provenance: { source_refs: remaining.meta.source_refs }, read_adapter_meta: remaining.meta })!
      expect(visible).toContain('Release note dated 2026-10-01 10:00:45 Vienna, current release note in the visible chain')
      expect(visible).toContain('direct successor noted 2026-10-01 10:00:45 Vienna')
      expect(visible).not.toMatch(/in force|Ein anderer Anfang|direct successor noted 2026-10-0[23]/)
    } finally { await exec(sql`UPDATE object_ref SET no_ai_usage=false WHERE id=${middle.source}::uuid`) }
    expect(await admitted(page)).toBe(true)
    const before = await read({ from: '2026-09-01T00:00:00Z', to: '2026-10-01T00:00:00Z' })
    expect(overview(before).release).toBeNull()
    expect(changeOverviewMarkdown({ records: before.records, provenance: { source_refs: before.meta.source_refs }, read_adapter_meta: before.meta })).not.toMatch(/Release note dated|current release note|in force/)
  })
})
