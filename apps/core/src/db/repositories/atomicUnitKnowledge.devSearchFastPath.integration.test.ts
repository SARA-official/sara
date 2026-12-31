import { createHash, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, expect, it } from 'vitest'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { readKnowledgeCandidates, readDevelopmentKnowledgeSearchRanks } from './atomicUnitKnowledge'
import { classifyDevelopmentQuestion, developmentSentenceWords } from '../../services/read-adapters/developmentQueryRoute'
import { KnowledgeAtomicReadGateway, type KnowledgeAtomicReadInput } from '../../services/read-adapters/KnowledgeAtomicReadGateway'
import { createDbStatementCounterScope } from '../../config/db-statement-counter'
import { KnowledgeReadAdapter } from '../../services/read-adapters/KnowledgeReadAdapter'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '61616161-6161-4161-8161-616161616161'
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const admin = createTestDb()
const db = createTenantContextTestDb()
afterAll(async () => { await Promise.all([db.destroy(), admin.destroy()]) })

function hash(value: string) { return createHash('sha256').update(value) }

type SeedUnit = { id: string; text: string; label: string; observedAt: string; sourceRef: string; subjectRef: string }

async function seedDevFixture(units: Array<{ text: string; label?: string; observedAt?: string }>) {
  await ensureTenant(admin, tenantId)
  const email = userId + '@example.test'
  await sql`INSERT INTO auth.users(id,aud,role,email,encrypted_password,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
    VALUES(${userId}::uuid,'authenticated','authenticated',${email},'x','{}','{}',now(),now())`.execute(admin)
  await sql`INSERT INTO public.user_profiles(id,user_id,email,full_name,tenant_id,role)
    VALUES(${userId}::uuid,${userId}::uuid,${email},'TEST dev reader',${tenantId}::uuid,'admin')`.execute(admin)
  await sql`INSERT INTO public.user_roles (tenant_id,user_id,role) VALUES (${tenantId}::uuid,${userId}::uuid,'admin')
    ON CONFLICT DO NOTHING`.execute(admin)
  const threadId = randomUUID()
  await admin.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId, owner_user_id: userId,
    visibility: 'private', title: 'Fictional dev search fixture' } as never).execute()
  const subjectRef = randomUUID()
  await admin.insertInto('object_ref').values({ id: subjectRef, tenant_id: tenantId, object_type: 'dev_file',
    object_id: randomUUID(), source_external_id: 'apps/core/src/example.ts', source_kind: 'user_created',
    source_hash: hash('dev subject fixture').digest('hex'), no_ai_usage: false } as never).execute()
  const seeded: SeedUnit[] = []
  for (const [index, unit] of units.entries()) {
    const messageId = randomUUID(), sourceRef = randomUUID(), unitId = randomUUID()
    const assessmentId = randomUUID(), headId = randomUUID(), operationId = randomUUID()
    const sourceHash = hash(unit.text).digest(), headHash = hash(unitId).digest()
    const observedAt = new Date(unit.observedAt ?? new Date(Date.UTC(2024, 0, 10 - index)).toISOString())
    await admin.insertInto('chat_messages').values({ id: messageId, thread_id: threadId, role: 'user',
      content: unit.text, ai_context_enabled: true } as never).execute()
    await admin.insertInto('object_ref').values({ id: sourceRef, tenant_id: tenantId, object_type: 'chat_message',
      object_id: messageId, source_kind: 'user_created', source_hash: sourceHash.toString('hex'),
      no_ai_usage: false } as never).execute()
    const label = unit.label ?? 'dev.finding'
    await admin.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenantId,
      subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
      unit_type: 'fact', label_key: label, label_schema_version: 1, value_type: 'structured',
      value_json: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: unit.text } },
      qualifiers_json: { schema_id: 'statement.v1', fields: { author_kind: 'owner', kind: 'finding' } },
      qualifier_schema_version: 1, observed_at: observedAt,
      semantic_fingerprint: headHash, canonical_meaning_hash: headHash, fingerprint_contract_version: 1,
      creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(), creation_operation_id: randomUUID(),
      sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()
    await admin.insertInto('atomic_unit_assessment').values({ id: assessmentId, tenant_id: tenantId,
      unit_id: unitId, support_state: 'supported', confirmation_state: 'user_confirmed',
      resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic',
      source_set_hash: headHash, evidence_set_hash: headHash, authority_policy_version: 'isolated-v1',
      label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1',
      assessment_operation_id: randomUUID() } as never).execute()
    await admin.insertInto('atomic_unit_derivation_source').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, source_object_ref_id: sourceRef, source_version: '1', source_hash: sourceHash,
      consumption_role: 'origin', observed_at: observedAt, sensitivity: 'internal',
      origin_operation_id: randomUUID(), canonical_address_hash: headHash } as never).execute()
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, unit_sequence: 1, previous_state: null, next_state: 'inactive', transition_type: 'materialized',
      reason_code: 'isolated_source_fixture', actor_type: 'system', transition_operation_id: randomUUID(),
      effective_at: observedAt } as never).execute()
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activate',
      reason_code: 'isolated_source_fixture', actor_type: 'system', affected_head_key: headHash,
      new_head_unit_id: unitId, new_head_assessment_id: assessmentId, new_head_exposure_state: 'active',
      expected_head_version: 0, resulting_head_version: 1, transition_operation_id: operationId,
      effective_at: observedAt } as never).execute()
    await admin.insertInto('atomic_unit_head').values({ id: headId, tenant_id: tenantId,
      subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
      label_key: label, label_semantic_major_version: 1, cardinality_key: unitId,
      head_key_hash: headHash, current_unit_id: unitId, current_assessment_id: assessmentId,
      exposure_state: 'active', head_version: 1, winning_operation_id: operationId } as never).execute()
    seeded.push({ id: unitId, text: unit.text, label, observedAt: observedAt.toISOString(), sourceRef, subjectRef })
  }
  return { threadId, subjectRef, seeded }
}

async function seedEdgeUnit(subjectRef: string, threadId: string, opts: {
  text: string; label?: string; observedAt?: string; mode: 'active' | 'noHead' | 'contested'; group?: string
}) {
  const messageId = randomUUID(), sourceRef = randomUUID(), unitId = randomUUID()
  const assessmentId = randomUUID(), headId = randomUUID(), operationId = randomUUID()
  const sourceHash = hash(opts.text).digest(), headHash = hash(unitId + 'edge').digest()
  const observedAt = new Date(opts.observedAt ?? new Date(Date.UTC(2024, 4, 1)).toISOString())
  const label = opts.label ?? 'dev.finding'
  await admin.insertInto('chat_messages').values({ id: messageId, thread_id: threadId, role: 'user',
    content: opts.text, ai_context_enabled: true } as never).execute()
  await admin.insertInto('object_ref').values({ id: sourceRef, tenant_id: tenantId, object_type: 'chat_message',
    object_id: messageId, source_kind: 'user_created', source_hash: sourceHash.toString('hex'),
    no_ai_usage: false } as never).execute()
  await admin.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenantId,
    subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
    unit_type: 'fact', label_key: label, label_schema_version: 1, value_type: 'structured',
    value_json: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: opts.text } },
    qualifiers_json: { schema_id: 'statement.v1', fields: { author_kind: 'owner', kind: 'finding' } },
    qualifier_schema_version: 1, observed_at: observedAt,
    semantic_fingerprint: headHash, canonical_meaning_hash: headHash, fingerprint_contract_version: 1,
    creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(), creation_operation_id: randomUUID(),
    sensitivity: 'internal', retention_class: 'tenant_memory' } as never).execute()
  await admin.insertInto('atomic_unit_assessment').values({ id: assessmentId, tenant_id: tenantId,
    unit_id: unitId, support_state: 'supported', confirmation_state: 'user_confirmed',
    resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic',
    source_set_hash: headHash, evidence_set_hash: headHash, authority_policy_version: 'isolated-v1',
    label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1',
    assessment_operation_id: randomUUID() } as never).execute()
  await admin.insertInto('atomic_unit_derivation_source').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, source_object_ref_id: sourceRef, source_version: '1', source_hash: sourceHash,
    consumption_role: 'origin', observed_at: observedAt, sensitivity: 'internal',
    origin_operation_id: randomUUID(), canonical_address_hash: headHash } as never).execute()
  await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
    unit_id: unitId, unit_sequence: 1, previous_state: null, next_state: 'inactive', transition_type: 'materialized',
    reason_code: 'isolated_source_fixture', actor_type: 'system', transition_operation_id: randomUUID(),
    effective_at: observedAt } as never).execute()
  if (opts.mode === 'contested') {
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, unit_sequence: 2, previous_state: 'inactive', next_state: 'contradicted', transition_type: 'head_contested',
      contradiction_group_id: opts.group, reason_code: 'SYNTHETIC_CONFLICT', actor_type: 'system',
      affected_head_key: headHash, new_head_contradiction_group_id: opts.group, new_head_exposure_state: 'contested',
      expected_head_version: 0, resulting_head_version: 1, transition_operation_id: operationId, effective_at: observedAt } as never).execute()
    await admin.insertInto('atomic_unit_head').values({ id: headId, tenant_id: tenantId,
      subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
      label_key: label, label_semantic_major_version: 1, cardinality_key: unitId,
      head_key_hash: headHash, current_unit_id: null, current_assessment_id: null,
      contradiction_group_id: opts.group, exposure_state: 'contested', head_version: 1, winning_operation_id: operationId } as never).execute()
  } else {
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activate',
      reason_code: 'isolated_source_fixture', actor_type: 'system', affected_head_key: headHash,
      new_head_unit_id: unitId, new_head_assessment_id: assessmentId, new_head_exposure_state: 'active',
      expected_head_version: 0, resulting_head_version: 1, transition_operation_id: operationId,
      effective_at: observedAt } as never).execute()
    if (opts.mode === 'active') {
      await admin.insertInto('atomic_unit_head').values({ id: headId, tenant_id: tenantId,
        subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
        label_key: label, label_semantic_major_version: 1, cardinality_key: unitId,
        head_key_hash: headHash, current_unit_id: unitId, current_assessment_id: assessmentId,
        exposure_state: 'active', head_version: 1, winning_operation_id: operationId } as never).execute()
    }
  }
  return { unitId, assessmentId, operationId, headHash, observedAt, label, sourceRef }
}

function candidateContext(question: string, fastPath: boolean) {
  const developmentQuestion = classifyDevelopmentQuestion(question)
  const sentence = developmentQuestion.route === 'sentence'
  const query = sentence ? developmentSentenceWords(developmentQuestion.tokens) : question.trim()
  return {
    input: { tenantId, userId, question, category: 'dev' as const, sourceState: 'auto' as const,
      knowledgePage: { offset: 0, size: 100 } } as KnowledgeAtomicReadInput,
    aboutMe: false, querySearch: true, mailPerson: false, subject: null, subjectRefs: [], linkedUnitIds: [],
    query, changePosition: null,
    ...(sentence ? { developmentTextRankOnly: true as const }
      : { developmentLiteral: { openTopic: developmentQuestion.openTopic, lanes: [], subjectRefs: [], unitIds: [] } }),
    developmentFastPath: fastPath,
  }
}

function orderedMatchIds(rows: Awaited<ReturnType<typeof readKnowledgeCandidates>>['rows']) {
  const wordMatches = rows.filter(row => row.lexical_word_match ?? Number(row.lexical_score) > 0)
  const directMatches = rows.filter(row => row.lexical_match === true)
  const matches = directMatches.length ? directMatches : wordMatches
  return matches.map(row => ({ ...row })).sort((left, right) =>
    (Number(right.lexical_score) || 0) - (Number(left.lexical_score) || 0)
    || Number(Boolean(right.lexical_word_match)) - Number(Boolean(left.lexical_word_match))
    || String(right.observed_at ?? '').localeCompare(String(left.observed_at ?? ''))
    || String(left.id).localeCompare(String(right.id)))
}

function rankMd5(rows: ReturnType<typeof orderedMatchIds>) {
  return createHash('md5').update(JSON.stringify(rows.map(row => ({
    id: row.id, lexical_score: row.lexical_score, lexical_match: row.lexical_match,
    lexical_word_match: row.lexical_word_match, lexical_exact_match: row.lexical_exact_match,
  })))).digest('hex')
}

function rowMd5(rows: Array<Record<string, unknown>>) {
  return createHash('md5').update(JSON.stringify([...rows].sort((left, right) =>
    String(left.id).localeCompare(String(right.id))))).digest('hex')
}

const fixture = [
  { text: 'Der Harness nutzt die Wissensbasis fuer jede Regel.', label: 'dev.rule' },
  { text: 'Harness und Wissen sind zwei getrennte Begriffe im Harness.', label: 'dev.decision' },
  { text: 'Die Wissensbasis dokumentiert die Entscheidung des Teams.', label: 'dev.finding' },
  { text: 'Das Team traf eine Entscheidung beim Harness fuer die Wissensbasis.', label: 'dev.finding' },
  { text: 'Harness Regel prueft die Wissensbasis ohne weitere Entscheidung.', label: 'dev.rule' },
  { text: 'Ein Satz ohne jeden gesuchten Begriff bleibt sichtbar.', label: 'dev.finding' },
  { text: 'Harnes ist eine absichtliche Schreibvariante fuer die Fuzzy-Suche.', label: 'dev.finding' },
  { text: 'Entscheidungen des Teams nennen Harness und Wissensbasis.', label: 'dev.finding' },
]

it('resolves dev search from postings and preserves ordered match/rank results', async () => {
  const fixtureSeed = await seedDevFixture(fixture)
  const rows = await sql<{ n: string }>`SELECT count(*)::text n FROM public.atomic_unit
    WHERE tenant_id=${tenantId}::uuid AND label_key LIKE 'dev.%'`.execute(admin)
  expect(Number(rows.rows[0]!.n)).toBe(fixture.length)
  await runWithDatabaseTenantContext(actor, async () => {
    for (const question of ['Harness', 'Wissen', 'Welche Entscheidung traf das Team beim Harness fuer die Wissensbasis?', 'ZzyzxQuantumXylophone']) {
      const oldContext = candidateContext(question, false)
      const newContext = candidateContext(question, true)
      const oldCounter = createDbStatementCounterScope('dev_search_old')
      const oldStarted = performance.now()
      const oldResult = await oldCounter.run(() => db.transaction().execute(trx => readKnowledgeCandidates(trx, oldContext)))
      const oldMs = performance.now() - oldStarted
      const newCounter = createDbStatementCounterScope('dev_search_new')
      const newStarted = performance.now()
      const newResult = await newCounter.run(() => db.transaction().execute(trx => readKnowledgeCandidates(trx, newContext)))
      const newMs = performance.now() - newStarted
      const oldOrdered = oldResult.rows.map(row => row).sort((a, b) => String(a.id).localeCompare(String(b.id)))
      const newOrdered = newResult.rows.map(row => row).sort((a, b) => String(a.id).localeCompare(String(b.id)))
      if (oldContext.developmentTextRankOnly) {
        const oldMd5 = rankMd5(orderedMatchIds(oldResult.rows))
        const newMd5 = rankMd5(orderedMatchIds(newResult.rows))
        expect(newMd5).toBe(oldMd5)
        // The sentence route keeps preparedRanking over the complete admitted
        // population: it must not take the postings fast path, and both runs
        // execute the same SQL shape.
        expect(newResult.developmentPopulationCount).toBeUndefined()
        expect(newResult.textPopulation).toBeUndefined()
        expect(newResult.rows).toHaveLength(fixture.length)
        expect(newCounter.wireQueries()).toBe(oldCounter.wireQueries())
        console.info('dev_search_fast_path', { question, route: 'sentence', oldMd5, newMd5,
          oldRows: oldResult.rows.length, newRows: newResult.rows.length,
          oldStatements: oldCounter.wireQueries(), newStatements: newCounter.wireQueries(),
          oldMs: Math.round(oldMs), newMs: Math.round(newMs) })
      } else {
        expect(JSON.stringify(newOrdered)).toBe(JSON.stringify(oldOrdered))
        expect(newResult.textPopulation).toEqual(oldResult.textPopulation)
        const oldMd5 = rowMd5(oldResult.rows), newMd5 = rowMd5(newResult.rows)
        expect(newMd5).toBe(oldMd5)
        console.info('dev_search_fast_path', { question, route: 'identifier', oldMd5, newMd5,
          oldRows: oldResult.rows.length, newRows: newResult.rows.length,
          oldStatements: oldCounter.wireQueries(), newStatements: newCounter.wireQueries(),
          oldMs: Math.round(oldMs), newMs: Math.round(newMs) })
      }
      // The gateway returns the complete delivery page before the adapter slices by cursor.
      const gateway = new KnowledgeAtomicReadGateway(db)
      const page = await gateway.read({
        tenantId, userId, question, category: 'dev', sourceState: 'auto',
        knowledgePage: { offset: 0, size: 100 },
      })
      expect(page).not.toBeNull()
      expect(page!.examinedCount).toBe(fixture.length)
      if (oldContext.developmentTextRankOnly) {
        expect(newResult.developmentPopulationCount).toBeUndefined()
      } else {
        expect(newResult.textPopulation?.count).toBe(fixture.length)
      }
      if (question === 'ZzyzxQuantumXylophone') {
        expect(page!.records).toEqual([])
        expect(page!.textFilter?.reason).toBe('NO_ADMITTED_TEXT_MATCH')
      } else {
        expect(page!.records.length).toBe(orderedMatchIds(newResult.rows).length)
      }
      if (!oldContext.developmentTextRankOnly) {
        // DB-PERF SLICE A: the admitted order/count basis matches the full projection
        // and supplies every ordered ref without lineage/object-link/reference output.
        const basisInput = { tenantId, userId, question, category: 'dev' as const, sourceState: 'auto' as const,
          knowledgePage: { offset: 0, size: 100 } }
        const basis = await gateway.readDevelopmentLiteralBasis(basisInput)
        const oldRefsUnique = [...new Set(page!.records.map(record => String(record.ref)))]
        expect(basis.orderedRefs).toEqual(oldRefsUnique)
        expect(basis.total).toBe(basis.orderedRefs.length)
        expect(new Set(basis.orderedRefs).size).toBe(basis.orderedRefs.length)
        expect(basis.examined).toBe(page!.examinedCount)
        expect(basis.omitted).toBe(page!.omittedCount)
        expect(basis.textFilter).toEqual(page!.textFilter)
        expect(basis.sourceState).toEqual(page!.sourceState)
        expect(basis.query).toBe(question.trim())
        expect(Object.keys(basis.admissionFailures)).toEqual([...Object.keys(basis.admissionFailures)].sort())
        expect(basis.admissionFailures).toEqual(page!.textFilter?.preTextAdmissionFailuresByReason)
        expect(basis.rejectedRefs).toEqual([...basis.rejectedRefs].sort())
        expect(basis.heads.every(head => head.length === 4 && basis.orderedRefs.includes(head[0]))).toBe(true)
        const second = await gateway.readDevelopmentLiteralBasis(basisInput)
        expect(second.orderedRefs).toEqual(basis.orderedRefs)
        expect(second.heads).toEqual(basis.heads)
        expect(second.admissionFailures).toEqual(basis.admissionFailures)
        console.info('dev_search_basis', { question, total: basis.total, examined: basis.examined,
          omitted: basis.omitted, heads: basis.heads.length, rejected: basis.rejectedRefs.length,
          admissionFailures: basis.admissionFailures, sourceState: basis.sourceState })
      } else {
        await expect(gateway.readDevelopmentLiteralBasis({ tenantId, userId, question, category: 'dev',
          sourceState: 'auto', knowledgePage: { offset: 0, size: 100 } }))
          .rejects.toThrow('DEVELOPMENT_LITERAL_BASIS_ROUTE_REQUIRED')
      }
      console.info('dev_search_gateway', { question, records: page!.records.length,
        examined: page!.examinedCount, omitted: page!.omittedCount,
        excluded: page!.textFilter?.excludedCount })
    }
    const gateway = new KnowledgeAtomicReadGateway(db)
    const adapter = new KnowledgeReadAdapter({} as never, {} as never, { atomic: gateway })
    const selectors = { domain: 'knowledge' as const, tenantId, userId, answerContract: 'list' as const,
      readMode: 'search' as const, category: 'dev' as const, sourceState: 'auto' as const,
      question: 'Welche Entscheidung traf das Team beim Harness fuer die Wissensbasis?', requestedCount: 2 }
    const expected = orderedMatchIds((await db.transaction().execute(trx =>
      readKnowledgeCandidates(trx, candidateContext(selectors.question, true)))).rows)
    const delivered: Array<Record<string, unknown>> = []
    let cursor: string | undefined
    let firstToken: string | null | undefined
    let firstHasMore = false
    let firstMentionsTotal = false
    let pages = 0
    do {
      const page = await adapter.read({ ...selectors, ...(cursor ? { cursor } : {}) })
      pages++
      if (pages === 1) {
        firstToken = page.meta.continuation.token
        firstHasMore = page.meta.coverage.has_more
        firstMentionsTotal = page.meta.limitations.some(line => line.includes(`of ${expected.length}`))
      }
      delivered.push(...page.records)
      cursor = page.meta.continuation.token ?? undefined
    } while (cursor)
    expect(delivered.map(record => record.ref)).toEqual(expected.map(row => `atomic_unit:${row.id}`))
    expect(firstToken).toBeTruthy()
    expect(firstHasMore).toBe(true)
    expect(firstMentionsTotal).toBe(true)
    expect(delivered).toHaveLength(expected.length)
    console.info('dev_search_adapter', { total: expected.length, delivered: delivered.length,
      pages, signed: Boolean(firstToken), hasMore: firstHasMore, totalInLimitation: firstMentionsTotal })

    // Source admission/NoAI: a withheld source removes the match from both the
    // full projection and the admitted order basis with identical accounting.
    await admin.updateTable('object_ref').set({ no_ai_usage: true })
      .where('id', '=', fixtureSeed.seeded[5]!.sourceRef).execute()
    const hiddenInput = { tenantId, userId, question: 'sichtbar', category: 'dev' as const,
      sourceState: 'auto' as const, knowledgePage: { offset: 0, size: 100 } }
    const hiddenPage = await gateway.read(hiddenInput)
    const hiddenBasis = await gateway.readDevelopmentLiteralBasis(hiddenInput)
    expect(hiddenPage?.records).toEqual([])
    expect(hiddenBasis.orderedRefs).toEqual([])
    expect(hiddenBasis.total).toBe(0)
    expect(hiddenBasis.admissionFailures.source_policy_or_lineage).toBe(1)
    expect(hiddenBasis.rejectedRefs).toEqual([`atomic_unit:${fixtureSeed.seeded[5]!.id}`])
    expect(hiddenBasis.examined).toBe(hiddenPage?.examinedCount)
    expect(hiddenBasis.omitted).toBe(hiddenPage?.omittedCount)
    expect(hiddenBasis.textFilter).toEqual(hiddenPage?.textFilter)
    expect(hiddenBasis.sourceState).toEqual(hiddenPage?.sourceState)
    console.info('dev_search_basis_noai', { question: 'sichtbar', basis: hiddenBasis })

    // Tenant isolation: both readers refuse a foreign tenant scope.
    const foreignTenant = randomUUID()
    await expect(gateway.read({ ...hiddenInput, tenantId: foreignTenant })).rejects.toThrow()
    await expect(gateway.readDevelopmentLiteralBasis({ ...hiddenInput, tenantId: foreignTenant })).rejects.toThrow()
    const foreignUser = randomUUID()
    await expect(gateway.read({ ...hiddenInput, userId: foreignUser })).rejects.toThrow()
    await expect(gateway.readDevelopmentLiteralBasis({ ...hiddenInput, userId: foreignUser })).rejects.toThrow()

    // DB-PERF A2 edge fixture: retirement/correction/evidence notices and contested
    // units exercise the set-based lifecycle and seed-head reads against the old path.
    const later = (day: number) => new Date(Date.UTC(2024, 4, day)).toISOString()
    const p = await seedEdgeUnit(fixtureSeed.subjectRef, fixtureSeed.threadId, {
      text: 'KorrekturSondeA2 alter Wert', label: 'dev.rule', observedAt: later(1), mode: 'noHead' })
    const r = await seedEdgeUnit(fixtureSeed.subjectRef, fixtureSeed.threadId, {
      text: 'KorrekturSondeA2 neuer Wert', label: 'dev.rule', observedAt: later(2), mode: 'active' })
    const e = await seedEdgeUnit(fixtureSeed.subjectRef, fixtureSeed.threadId, {
      text: 'NachweisA2 ohne Suchbegriff', label: 'dev.finding', observedAt: later(3), mode: 'active' })
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: p.unitId, unit_sequence: 3, previous_state: 'active', next_state: 'superseded', transition_type: 'user_correct',
      superseding_unit_id: r.unitId, reason_code: 'USER_CORRECTION', actor_type: 'system',
      transition_operation_id: randomUUID(), effective_at: later(4) } as never).execute()
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: p.unitId, unit_sequence: 4, previous_state: 'superseded', next_state: 'superseded',
      transition_type: 'evidence_changed', superseding_unit_id: e.unitId,
      reason_code: 'OWNER_CORRECTION_EVIDENCE', actor_type: 'system',
      transition_operation_id: randomUUID(), effective_at: later(5) } as never).execute()
    const i = await seedEdgeUnit(fixtureSeed.subjectRef, fixtureSeed.threadId, {
      text: 'RetractSondeA2 alter Wert', label: 'dev.rule', observedAt: later(1), mode: 'noHead' })
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: i.unitId, unit_sequence: 3, previous_state: 'active', next_state: 'invalidated', transition_type: 'user_retract',
      reason_code: 'USER_RETRACT', actor_type: 'system', transition_operation_id: randomUUID(),
      effective_at: later(6) } as never).execute()
    const group = randomUUID()
    const c1 = await seedEdgeUnit(fixtureSeed.subjectRef, fixtureSeed.threadId, {
      text: 'WiderspruchA2 Meinung A', label: 'dev.decision', observedAt: later(1), mode: 'contested', group })
    const c2 = await seedEdgeUnit(fixtureSeed.subjectRef, fixtureSeed.threadId, {
      text: 'WiderspruchA2 Meinung B', label: 'dev.decision', observedAt: later(2), mode: 'contested', group })
    for (const question of ['KorrekturSondeA2', 'RetractSondeA2', 'WiderspruchA2']) {
      const edgeInput = { tenantId, userId, question, category: 'dev' as const, sourceState: 'auto' as const,
        knowledgePage: { offset: 0, size: 100 } }
      const edgeOld = await gateway.read(edgeInput)
      const edgeBasis = await gateway.readDevelopmentLiteralBasis(edgeInput)
      const edgeRefs = [...new Set(edgeOld!.records.map(record => String(record.ref)))]
      expect(edgeOld!.records.length).toBeGreaterThan(0)
      expect(edgeBasis.orderedRefs).toEqual(edgeRefs)
      expect(edgeBasis.total).toBe(edgeBasis.orderedRefs.length)
      expect(edgeBasis.examined).toBe(edgeOld!.examinedCount)
      expect(edgeBasis.omitted).toBe(edgeOld!.omittedCount)
      expect(edgeBasis.textFilter).toEqual(edgeOld!.textFilter)
      expect(edgeBasis.sourceState).toEqual(edgeOld!.sourceState)
      expect(edgeBasis.admissionFailures).toEqual(edgeOld!.textFilter?.preTextAdmissionFailuresByReason)
      expect(edgeBasis.rejectedRefs).toEqual([...edgeBasis.rejectedRefs].sort())
      expect(edgeBasis.heads.map(head => head[0])).toEqual([...new Set(edgeBasis.orderedRefs)])
      if (question === 'KorrekturSondeA2') {
        expect(edgeRefs).toContain(`atomic_unit:${p.unitId}`)
        expect(edgeRefs).toContain(`atomic_unit:${r.unitId}`)
      }
      if (question === 'RetractSondeA2') expect(edgeRefs).toContain(`atomic_unit:${i.unitId}`)
      if (question === 'WiderspruchA2') {
        expect(edgeRefs).toContain(`atomic_unit:${c1.unitId}`)
        expect(edgeRefs).toContain(`atomic_unit:${c2.unitId}`)
      }
      console.info('dev_search_basis_edge', { question, total: edgeBasis.total, examined: edgeBasis.examined,
        omitted: edgeBasis.omitted, refs: edgeRefs })
    }
  }, 60_000)
})
