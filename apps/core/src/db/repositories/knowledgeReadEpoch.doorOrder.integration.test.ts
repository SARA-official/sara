import { createHmac, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import pg from 'pg'
import { afterAll, describe, expect, it } from 'vitest'
import { scoreQuestionUnits, buildQuestionIndex, displayValue, exactfTerms, nameWords, type QuestionUnit } from '../../services/chat/ChatQuestionContextPackage'

const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL || process.env.TEST_DATABASE_URL || ''
const pool = new pg.Pool({ connectionString: adminUrl, max: 1 })
const tenant = '11111111-1111-4111-8111-111111111111'
const actor = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'

afterAll(() => pool.end())

describe('exactfTerms', () => {
  it('marks literal identifiers and proper nouns', () => {
    const terms = exactfTerms('What is 1.119 SARA doing?', w => w)
    expect(terms.find(t => t.word === '1.119')).toMatchObject({ literal: true, proper: false })
    expect(terms.find(t => t.word === 'sara')).toMatchObject({ literal: false, proper: true })
    expect(terms.find(t => t.word === 'doing')).toMatchObject({ literal: false, proper: false })
  })
})

describe('nameWords', () => {
  it('splits on non-alphanumeric boundaries without rankingTerm filter', () => {
    const result = nameWords('Max Müller-Lüdenscheidt')
    // words() folds diacritics (NFKD) exactly like immutable_unaccent in the SQL name split.
    expect(result).toEqual(['max', 'muller', 'ludenscheidt'])
  })
  it('deduplicates', () => {
    expect(nameWords('a b a')).toEqual(['a', 'b'])
  })
})

describe('buildQuestionIndex and scoreQuestionUnits', () => {
  const units: QuestionUnit[] = [
    { id: 'u1', label: 'dev.card', kind: 'card', authority: 'user_explicit', observed: '2026-01-01',
      text: 'SARA knowledge reader optimization' },
    { id: 'u2', label: 'dev.fix', kind: 'fix', authority: 'user_explicit', observed: '2026-01-02',
      text: 'Chat question context package performance' },
    { id: 'u3', label: 'email.evidence', kind: 'evidence', authority: 'user_confirmed', observed: '2026-01-03',
      text: 'Door ordering matches epoch page' },
  ]
  it('builds a reusable index', () => {
    const index = buildQuestionIndex(units)
    expect(index.uniqueCount).toBe(3)
    expect(index.vocabulary.size).toBeGreaterThan(0)
    expect(index.average).toBeGreaterThan(0)
  })
  it('scoreQuestionUnits with index matches without index', () => {
    const index = buildQuestionIndex(units)
    const withIndex = scoreQuestionUnits('knowledge reader', units, undefined, undefined, index)
    const withoutIndex = scoreQuestionUnits('knowledge reader', units)
    for (const [id, score] of withIndex) {
      expect(withoutIndex.get(id)).toBeCloseTo(score, 10)
    }
  })
  it('applies df filter matching exactfScores SQL', () => {
    const manyUnits: QuestionUnit[] = Array.from({ length: 100 }, (_, i) => ({
      id: `u${i}`, label: 'dev.card', kind: 'card', authority: 'user_explicit',
      observed: '2026-01-01', text: `common word unit ${i}`,
    }))
    const index = buildQuestionIndex(manyUnits)
    const scores = scoreQuestionUnits('common', manyUnits, undefined, undefined, index)
    for (const [, score] of scores) expect(score).toBeGreaterThanOrEqual(0)
  })
})

describe('door order integration (check ii)', () => {
  // Ten door questions: the epoch door page (SQL hookOrder over the persisted postings and the
  // S37 vector copy) must list the same units in the same order as the fallback rule
  // scoreQuestionUnits over the same admitted units and the same exact cosine ranks.
  it('epoch door page equals the fallback order for 10 of 10 questions', async () => {
    if (!adminUrl) return
    const { sql } = await import('kysely')
    if (!process.env.GENERAL_ENCRYPTION_KEYRING_FILE && process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE !== 'true') {
      process.env.SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE = 'true'
      process.env.ENCRYPTION_KEY ??= 'door-order-integration-' + randomUUID()
    }
    const { createTestDb, createTenantContextTestDb, ensureTenant } = await import('../../tests/heartbeat/test-fixtures')
    const { runWithDatabaseTenantContext } = await import('../../services/DatabaseTenantContext')
    const { buildKnowledgeReadEpoch, publishKnowledgeReadEpoch } = await import('../../services/read-adapters/KnowledgeReadProjection')
    const { readRankedKnowledgePage } = await import('./knowledgeCandidateRead')
    const { SARA_OWNER_TENANT_ID } = await import('../../config/ownerTenant')
    const admin = createTestDb(), db = createTenantContextTestDb()
    const tenantId = SARA_OWNER_TENANT_ID, userId = randomUUID(), email = userId + '@example.test'
    const previousDoorActor = process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID
    process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID = userId
    const identity = { tenantId, userId, tenantRole: 'admin' }
    try {
      await ensureTenant(admin, tenantId).catch(() => undefined)
      await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
        VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())`.execute(admin)
      await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
        VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST door order',${tenantId}::uuid,'admin')`.execute(admin)
      await sql`INSERT INTO public.user_roles(user_id,tenant_id,role) VALUES(${userId}::uuid,${tenantId}::uuid,'admin')`.execute(admin)
      // Deterministic population: shared, rare and prefix-related words, distinct observation times.
      const vocabulary = ['epoch', 'reader', 'door', 'vector', 'cosine', 'posting', 'digest', 'harness', 'planner', 'ranking',
        'fallback', 'prefix', 'lexicon', 'sentence', 'question', 'answer', 'thread', 'worker', 'revision', 'snapshot']
      const random = (seed: number) => () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
      const next = random(1119)
      const now = Date.parse('2026-12-18T12:00:00Z')
      const units = Array.from({ length: 80 }, (_, i) => {
        const words = Array.from({ length: 6 + (i % 5) }, () => vocabulary[Math.floor(next() * vocabulary.length)]!)
        if (i % 7 === 0) words.push('rarissimum' + (i % 3))
        return { id: randomUUID(), text: words.join(' '), observed: new Date(now - i * 60_000).toISOString(),
          vector: [next() - 0.5, next() - 0.5, next() - 0.5] }
      })
      const scope = { tenantId, userId, sourceState: 'active', mode: 'hook', role: 'planner',
        model: { provider: 'test', model: 'test', dimensions: 3 } } as const
      const epoch = await runWithDatabaseTenantContext(identity, async () => {
        const projection = await buildKnowledgeReadEpoch(db, scope)
        projection.admitted = units.map(unit => ({
          candidate: { id: unit.id, head_id: null, head_version: null, qualifiers_json: {} },
          record: { ref: 'atomic_unit:' + unit.id, question_version: '1', observed_at: unit.observed,
            value: { value: unit.text }, label_key: 'dev.finding', qualifiers: {} },
          sources: [], status: 'active',
        })) as typeof projection.admitted
        projection.vectors = units.map(unit => ({ unit_id: unit.id, embedding_id: randomUUID(), object_type: 'dev_topic',
          embedding: JSON.stringify(unit.vector) }))
        return publishKnowledgeReadEpoch(db, projection)
      })
      expect(epoch).toBeTruthy()
      const questions = ['epoch reader door', 'vector cosine ranking', 'Rarissimum0 harness', 'prefix lexic fallback',
        'planner thread revision', 'snapshot digest posting', 'answer question sentence', 'worker epoch vector',
        'door fallback harness planner', 'rarissimum2 lexicon']
      let equal = 0
      for (const [q, question] of questions.entries()) {
        const queryVector = [Math.cos(q), Math.sin(q), 0.3 * (q % 3) - 0.3]
        // Production ranks the fallback's vectors in PostgreSQL as well (pgvector float4 cosine);
        // a JS double cosine can swap near-equal neighbours.
        const ranked = await sql<{ unit_id: string; rank: string }>`
          SELECT v.unit_id::text, row_number() OVER (ORDER BY min(v.embedding <=> ${JSON.stringify(queryVector)}::vector), v.unit_id) AS rank
          FROM public.knowledge_read_vector_v1 v WHERE v.epoch=${epoch}::uuid GROUP BY v.unit_id`.execute(admin)
        const vectorRank = new Map(ranked.rows.map(row => [row.unit_id, Number(row.rank)]))
        expect(vectorRank.size).toBe(units.length)
        const ranking = { rankingIdentity: 'door-order-' + q, semanticAvailable: true,
          vectorLiteral: () => sql`${JSON.stringify(queryVector)}::vector`, rankRelation: () => undefined } as never
        const page = await db.transaction().execute(trx => runWithDatabaseTenantContext(identity, () =>
          readRankedKnowledgePage(trx, scope, { question, objects: [], ranking }, undefined, { size: 50, group: 'primary' })))
        const fallbackUnits: QuestionUnit[] = units.map(unit => ({ id: unit.id, label: 'dev.finding', kind: 'dev.finding',
          // Same text as the epoch projection and the gateway fallback: displayValue(value) + displayValue(qualifiers).
          authority: '', observed: unit.observed, text: [displayValue({ value: unit.text }), displayValue({})].filter(Boolean).join('\n'),
          vectorRank: vectorRank.get(unit.id) }))
        const scores = scoreQuestionUnits(question, fallbackUnits)
        const fallback = fallbackUnits.filter(unit => (scores.get(unit.id) ?? 0) > 0)
          .sort((a, b) => scores.get(b.id)! - scores.get(a.id)! || b.observed.localeCompare(a.observed)).map(unit => unit.id)
        const epochPage = page.rows.map(row => row.id)
        expect(epochPage.length).toBe(Math.min(50, fallback.length))
        if (epochPage.every((id, i) => fallback[i] === id)) equal++
        else {
          const at = epochPage.findIndex((id, i) => fallback[i] !== id)
          console.info('door_order_mismatch', JSON.stringify({ q, at, epoch: [scores.get(epochPage[at]!), units.findIndex(u => u.id === epochPage[at])],
            fallback: [scores.get(fallback[at]!), units.findIndex(u => u.id === fallback[at])] }))
        }
      }
      expect(equal).toBe(10)
    } finally {
      if (previousDoorActor === undefined) delete process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID
      else process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID = previousDoorActor
      await Promise.all([db.destroy(), admin.destroy()])
    }
  }, 120_000)
})
