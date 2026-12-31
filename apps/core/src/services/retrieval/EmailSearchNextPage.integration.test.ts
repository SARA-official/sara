import { randomUUID } from 'node:crypto'
import { CompiledQuery, sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { createTenantContextTestDb, createTestDb } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { PreparedEmbeddingService } from '../prepared-work/PreparedEmbeddingService'
import { generalMarkdown } from '../../ai-employees/canonical/runtime/readPageMarkdown'
import { createDefaultReadAdapterRegistry, readWorkspaceDomain } from '../read-adapters/ReadAdapterRegistry'
import { EmailReadAdapter, type EmailWorkspaceReadInput } from '../read-adapters/EmailReadAdapter'
import { deliveredMailKey } from '../read-adapters/EmailReadCursor'
import { EmailRetrievalGatewayService } from './EmailRetrievalGatewayService'

/** F203: mail arrives all the time, also between two pages of one search. */
const tenantId = randomUUID(), userId = randomUUID(), accountId = randomUUID(), threadId = randomUUID()
const from = 'sender@nextpage.invalid', to = 'owner@nextpage.invalid'
let admin: Kysely<Database>
let db: Kysely<Database>
const names = new Map<string, string>()
const run = <Row>(text: string, values: unknown[] = []) => admin.transaction().execute(async trx => {
  await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
  return trx.executeQuery(CompiledQuery.raw(text, values) as CompiledQuery<Row>)
})

/** A mailbox with one conversation. */
async function box(provider: string, holder = userId, status = 'active') {
  const account = randomUUID(), thread = randomUUID()
  await run(`INSERT INTO public.integration_account (id, tenant_id, user_id, provider, account_email, account_label, provider_account_id,
      status, enabled_products, capabilities, delta_cursor, next_sync_at, is_primary)
    VALUES ($1::uuid, $2, $3, $4, $5, 'box', $1::text, $6, '{"mail":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), false)`, [account, tenantId, holder, provider, to, status])
  await run(`INSERT INTO public.email_thread (id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
      subject_norm, subject_canonical, last_message_at, message_count, last_sender, last_direction)
    VALUES ($1::uuid, $2, $3, $4, $5, $1::text, 'box', 'box', now(), 1, $6, 'inbound')`, [thread, tenantId, holder, provider, account, from])
  return { provider, account, thread, holder }
}
async function mail(name: string, minutesAgo: number, { sender = from, cc = [] as string[], word = 'blattwerk',
  into = { provider: 'imap', account: accountId, thread: threadId, holder: userId } } = {}) {
  const id = randomUUID()
  names.set(`email_message:${id}`, name)
  await run(`INSERT INTO public.email_message (id, tenant_id, user_id, thread_id, source_provider, source_account_id, source_object_id,
      from_addr, to_addrs, cc_addrs, to_emails_norm, cc_emails_norm, subject, snippet, body_text, direction, received_at, sent_at,
      from_email_norm, provider_message_id, provider_thread_id, flags, raw)
    VALUES ($1, $2, $3, $4, $16, $5, $6, $7::jsonb, $8::jsonb, $13::jsonb, $9::jsonb, $14::jsonb, $10, $15, $15, 'inbound',
      now() - make_interval(mins => $11), now() - make_interval(mins => $11), $12, $6, 'nextpage', '{}'::jsonb, '{}'::jsonb)`,
  [id, tenantId, into.holder, into.thread, into.account, `message-${id}`, JSON.stringify({ email: sender }), JSON.stringify([{ email: to }]), JSON.stringify([to]), `${word} ${name}`, minutesAgo, sender,
    JSON.stringify(cc.map(email => ({ email }))), JSON.stringify(cc), word, into.provider])
  return id
}
/** Gives a mail a stored passage. The first number of the vector is its closeness to the question [1, 0, ...]. */
async function passage(messageId: string, closeness: number, current = true) {
  const hash = messageId.replaceAll('-', '').repeat(2), chunk = randomUUID(), vector = Array(1536).fill(0)
  vector[0] = closeness
  vector[1] = Math.sqrt(1 - closeness * closeness)
  const { rows: [ref] } = await run<{ id: string }>(`INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_hash) VALUES ($1, 'email_message', $2, $3)
    ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET source_hash = EXCLUDED.source_hash RETURNING id`, [tenantId, messageId, hash])
  await run(`INSERT INTO public.rag_chunk (id, tenant_id, object_ref_id, source_hash, chunk_kind, chunk_index, chunk_text, chunk_hash, token_count, metadata_json, trust_tier, is_current)
    VALUES ($1, $2, $3, $4, 'source', 0, 'passage', $4, 1, '{}'::jsonb, 'tenant_internal', true)`, [chunk, tenantId, ref!.id, hash])
  await run(`INSERT INTO public.prepared_chunk_embedding (tenant_id, object_ref_id, rag_chunk_id, source_hash, embedding_provider, embedding_model, embedding_dim,
      embedding_version, vector_data, vector_hash, status, token_count, cost_units, is_current, object_type)
    VALUES ($1, $2, $3, $4, 'openai', 'text-embedding-3-small', 1536, 1, $5::vector(1536), $4, $6, 1, 0, $7, 'email_message')`,
  [tenantId, ref!.id, chunk, hash, `[${vector.join(',')}]`, current ? 'ready' : 'stale', current])
  await run(`INSERT INTO public.prepared_retrieval_index_state (tenant_id, object_ref_id, source_hash, registry_hash, index_version, status, sparse_chunk_count,
      dense_embedding_count, embedding_provider, embedding_model, artifact_fingerprint, indexed_at)
    VALUES ($1, $2, $3, $4, 'v1', 'ready', 1, 1, 'openai', 'text-embedding-3-small', $4, now())`, [tenantId, ref!.id, hash, 'd'.repeat(64)])
}
const read = (extra: Partial<EmailWorkspaceReadInput>) => runWithDatabaseTenantContext(
  { tenantId, userId, tenantRole: 'owner', isPlatformAdmin: false }, () => new EmailReadAdapter(new EmailRetrievalGatewayService(db)).read({
    domain: 'email', tenantId, userId, answerContract: 'list', readMode: 'list', topicTerms: ['blattwerk'], count: 2, ...extra } as EmailWorkspaceReadInput))
type Page = Awaited<ReturnType<typeof read>>
const shown = (page: Page) => page.records.map(record => names.get(String(record.ref)))
const delivered = (...pages: Page[]) => new Set(pages.flatMap(page => page.records.map(deliveredMailKey)))

beforeAll(async () => {
  admin = createTestDb()
  db = createTenantContextTestDb()
  await run('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [tenantId, `nextpage-${tenantId.slice(0, 8)}`])
  await run(`INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ($1, 'authenticated', 'authenticated', $2, '', $3::jsonb, '{}'::jsonb, now(), now())`, [userId, `login-${userId}@nextpage.invalid`, JSON.stringify({ tenant_id: tenantId })])
  await run(`INSERT INTO public.integration_account (id, tenant_id, user_id, provider, account_email, account_label, provider_account_id,
      status, enabled_products, capabilities, delta_cursor, next_sync_at, is_primary)
    VALUES ($1, $2, $3, 'imap', $4, 'nextpage', 'nextpage', 'active', '{"mail":true}'::jsonb, '{}'::jsonb, '{}'::jsonb, now(), true)`, [accountId, tenantId, userId, to])
  await run(`INSERT INTO public.email_thread (id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
      subject_norm, subject_canonical, last_message_at, message_count, last_sender, last_direction)
    VALUES ($1, $2, $3, 'imap', $4, 'nextpage', 'nextpage', 'nextpage', now(), 1, $5, 'inbound')`, [threadId, tenantId, userId, accountId, from])
})

afterAll(async () => {
  for (const table of ['prepared_retrieval_index_state', 'prepared_chunk_embedding', 'rag_chunk', 'email_message', 'email_thread', 'integration_account', 'object_ref'])
    await run(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined)
  await db?.destroy()
  await admin?.destroy()
})

it('finds the mails of a person by role, pages them by date and answers an unknown person with a finished zero', async () => {
  const ada = 'ada@nextpage.invalid', word = 'laubwerk'
  await mail('ada-1', 5, { sender: ada, word })
  await mail('ada-2', 6, { sender: ada, word })
  await mail('ada-3', 7, { sender: ada, word: 'wurzelwerk' })
  await mail('copy', 8, { cc: [ada], word })
  const locked = await mail('locked', 4, { sender: ada, word })
  await run(`INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_hash, no_ai_usage) VALUES ($1, 'email_message', $2, 'nextpage', true)
    ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage = true`, [tenantId, locked])
  // A question, no search terms: the page is chosen by date, and the word of the question leaves no mail out.
  const ask = (email: string, role: 'sender' | 'recipient' | 'any', extra: Partial<EmailWorkspaceReadInput> = {}) => read({ topicTerms: undefined, question: word,
    answerContract: 'research', orderBy: 'newest_first', participants: [{ email, role }], ...extra })
  const first = await ask(ada, 'sender')
  expect(shown(first)).toEqual(['ada-1', 'ada-2'])
  expect(first.meta.coverage).toMatchObject({ examined_count: 3, has_more: true })
  expect(shown(await ask(ada, 'sender', { cursor: first.meta.continuation.token! }))).toEqual(['ada-3'])
  expect(shown(await ask(ada, 'recipient'))).toEqual(['copy'])
  expect(shown(await ask(ada, 'any', { count: 10 }))).toEqual(['ada-1', 'ada-2', 'ada-3', 'copy'])
  // An order by relevance scores all of them: the mails with the word come first.
  expect(shown(await ask(ada, 'sender', { orderBy: undefined, count: 10 }))).toEqual(['ada-1', 'ada-2', 'ada-3'])
  const nobody = await ask('nobody@nextpage.invalid', 'any')
  expect(nobody.records).toEqual([])
  expect(nobody.meta.coverage).toMatchObject({ examined_count: 0, predicate_exhausted: true, has_more: false })
})

it('orders a question alone by closeness, under the rights of the reader', async () => {
  for (const [name, closeness, minutes] of [['far', 0.1, 1], ['near', 0.9, 90], ['middle', 0.5, 45]] as const)
    await passage(await mail(`q-${name}`, minutes, { word: 'moosgrund' }), closeness)
  // Without a meaning index only its word finds it. The others: a withdrawn vector, and a mail locked for AI use.
  await mail('q-word', 60, { word: 'spazieren' })
  await passage(await mail('q-withdrawn', 2, { word: 'moosgrund' }), 0.99, false)
  const locked = await mail('q-locked', 3, { word: 'spazieren' })
  await passage(locked, 0.98)
  await run("UPDATE public.object_ref SET no_ai_usage = true WHERE tenant_id = $1 AND object_type = 'email_message' AND object_id = $2", [tenantId, locked])
  const embedding = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockResolvedValue({ vector: [1, ...Array(1535).fill(0)], dimensions: 1536,
    provider: 'openai', model: 'text-embedding-3-small', tokenCount: 1 })
  try {
    const ask = (extra: Partial<EmailWorkspaceReadInput> = {}) => read({ topicTerms: undefined, question: 'Wo waren wir spazieren?', answerContract: 'research', ...extra })
    const first = await ask()
    expect(new Set(shown(first))).toEqual(new Set(['q-near', 'q-word']))
    const second = await ask({ cursor: first.meta.continuation.token!, deliveredMail: delivered(first) })
    expect(shown(second)).toEqual(['q-middle', 'q-far'])
    expect(second.meta.coverage.has_more).toBe(false)
  } finally { embedding.mockRestore() }
})

it('answers a question from the read of SARA to the text she gets', async () => {
  // Through the same door as workspace_read. Red when the mail reader is not connected to the search, or falls back to a list by time.
  const wanted = await mail('q-chain', 500, { word: 'quittenbaum' })
  await mail('q-newer', 1, { word: 'eichenlaub' })
  const embedding = vi.spyOn(PreparedEmbeddingService.prototype, 'embedQuery').mockRejectedValue(new Error('EMBEDDING_UNAVAILABLE'))
  try {
    const page = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'owner', isPlatformAdmin: false }, () => readWorkspaceDomain(createDefaultReadAdapterRegistry(db),
      { domain: 'email', tenantId, userId, answerContract: 'research', readMode: 'list', question: 'Wo steht der Quittenbaum?', count: 5 } as never, { timeoutMs: 30_000 }))
    expect(page.records.map(record => record.ref)).toEqual([`email_message:${wanted}`])
    const result = { records: page.records, provenance: { source_refs: page.meta.source_refs }, coverage: page.meta.coverage, read_adapter_meta: page.meta }
    const text = generalMarkdown(result, result, {})!
    expect(text).toContain('quittenbaum q-chain')
    expect(text).toContain('"quittenbaum"')
    expect(text).toContain('The meaning of the question could not be compared this time.')
  } finally { embedding.mockRestore() }
})

it('looks up knowledge that points to a mail over its own index', async () => {
  const plan = await admin.transaction().execute(async trx => {
    await sql`SELECT set_config('enable_seqscan', 'off', true)`.execute(trx)
    return sql`EXPLAIN SELECT id FROM public.atomic_unit WHERE tenant_id = ${tenantId}::uuid AND workspace_key = ${tenantId}::uuid
      AND value_json #>> '{fields,target,object_type}' = 'email_message'`.execute(trx)
  })
  expect(JSON.stringify(plan.rows)).toContain('idx_atomic_unit_mail_reference')
})

it('lists the latest mails with a term as a whole word in any of its forms before those with a word start or scattered words', async () => {
  await mail('start', 1, { word: 'Blattrechnungsnummer' })
  await mail('apart', 2, { word: 'Zweig Werk Ast' })
  await mail('plural', 5, { word: 'Blattrechnungen' })
  await mail('together', 8, { word: 'Zweig Ast' })
  await mail('exact', 9, { word: 'Blattrechnung' })
  const page = await read({ topicTerms: ['Blattrechnung', 'Zweig Ast'], orderBy: 'newest_first', count: 5 })
  expect(shown(page)).toEqual(['plural', 'together', 'exact', 'start', 'apart'])
  expect(page.meta.limitations.join(' ')).toContain('first 3 mails in which a term stands as a whole word, then 2 others')
})

it('reads the own imported archive as a mailbox like any other, and no other archive', async () => {
  const other = randomUUID(), word = 'farnkraut', scribe = 'scribe@nextpage.invalid'
  await run(`INSERT INTO auth.users (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
    VALUES ($1, 'authenticated', 'authenticated', $2, '', $3::jsonb, '{}'::jsonb, now(), now())`, [other, `login-${other}@nextpage.invalid`, JSON.stringify({ tenant_id: tenantId })])
  await mail('current', 5, { sender: scribe, word })
  await mail('archived', 900, { sender: scribe, word, into: await box('mail_import') })
  await mail('archive of somebody else', 3, { sender: scribe, word, into: await box('mail_import', other) })
  await mail('disconnected archive', 4, { sender: scribe, word, into: await box('mail_import', userId, 'revoked') })
  for (const extra of [{ topicTerms: [word] }, { topicTerms: undefined, participants: [{ email: scribe, role: 'sender' as const }], orderBy: 'newest_first' as const },
    { topicTerms: undefined, orderBy: 'newest_first' as const, count: 50 }]) {
    const page = await read({ count: 10, ...extra })
    expect(shown(page).filter(name => name === 'current' || name?.includes('archive')).sort()).toEqual(['archived', 'current', 'disconnected archive'])
    // It never synchronizes, so it is no mailbox whose sync stopped. The only one here is the IMAP mailbox, which has no login.
    expect(page.meta.mailbox_status?.sync_unavailable ?? 1).toBe(1)
    expect(page.meta.limitations.join(' ')).not.toContain('imported mailbox')
  }
})

it('goes on after mail arrived, repeats nothing, counts on, and checks every right again', async () => {
  for (const [name, minutes] of [['a', 10], ['b', 20], ['c', 30], ['d', 40], ['e', 50]] as const) await mail(name, minutes)
  const [hidden] = (await run<{ id: string }>("SELECT id FROM public.email_message WHERE tenant_id = $1 AND subject = 'blattwerk d'", [tenantId])).rows
  const first = await read({})
  expect(shown(first)).toEqual(['a', 'b'])
  expect(first.meta.coverage).toMatchObject({ examined_count: 5, has_more: true })

  // One mail arrives, and one that was not shown yet is locked for AI use.
  await mail('new', 1)
  await run(`INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_hash, no_ai_usage) VALUES ($1, 'email_message', $2, 'nextpage', true)
    ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET no_ai_usage = true`, [tenantId, hidden!.id])
  const cursor = first.meta.continuation.token!
  await expect(read({ cursor })).rejects.toMatchObject({ reason: 'revision_changed' })
  const second = await read({ cursor, deliveredMail: delivered(first) })
  expect(shown(second)).toEqual(['new', 'c'])
  expect(second.meta.coverage).toMatchObject({ shown_before: 2, examined_count: 3, has_more: true })
  expect(second.meta.limitations.join(' ')).toContain('1 matching mail ranks before mails already shown')

  const third = await read({ cursor: second.meta.continuation.token!, deliveredMail: delivered(first, second) })
  expect(shown(third)).toEqual(['e'])
  expect(third.meta.coverage).toMatchObject({ shown_before: 4, has_more: false })

  // The mail of the mailbox is removed from SARA: nothing more comes, whatever was delivered before.
  await run(`UPDATE public.integration_account SET status = 'revoked', capabilities = '{"mail_archive":{}}'::jsonb WHERE id = $1`, [accountId])
  const closed = await read({ cursor, deliveredMail: delivered(first) }).catch(() => undefined)
  expect(closed?.records ?? []).toEqual([])
})
