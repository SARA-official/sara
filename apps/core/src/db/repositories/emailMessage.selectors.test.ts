import { expect, it } from 'vitest'
import { sql } from 'kysely'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { authorizedMessageRead, lexicalMessageSourcesQuery, recencyParticipantIdsQuery } from './emailMessage'

const id = '11111111-1111-4111-8111-111111111111'
const owner = { userId: id, accountIds: [id] }

it('names only the given selectors, so the thread index can serve a few threads', async () => {
  const { db } = createRecordingKysely(() => [])
  const text = (input: object) => authorizedMessageRead({ tenantId: id, owner, ...input } as never, sql`em.id`).compile(db).sql
  expect(text({ threadIds: [id] })).toContain('em.thread_id = ANY(')
  expect(text({ threadIds: [id] })).not.toContain('em.id = ANY(')
  expect(text({ messageIds: [id] })).not.toContain('em.thread_id = ANY(')
  expect(text({ messageIds: [id], threadIds: [id] })).toMatch(/em\.id = ANY\([^)]*\)?.* OR em\.thread_id = ANY\(/s)
  // An empty selection still selects nothing and never the whole mailbox.
  expect(text({ messageIds: [] })).toContain('em.id = ANY(')
  await db.destroy()
})

it('scores a page from its own vectors when the candidates carry no score', async () => {
  const { db } = createRecordingKysely(() => [])
  const text = (rank?: ReturnType<typeof sql>) => lexicalMessageSourcesQuery({ tenantId: id },
    [{ message_id: id, sparse_score: 0 }], sql`'alpha'::tsquery`, owner, rank).compile(db).sql
  // The same formula on both ways: full word above 2, word start between 0 and 1.
  expect(text(sql`'alpha:*'::tsquery`)).toContain("GREATEST(ts_rank_cd(em.search_vector,'alpha:*'::tsquery)::double precision,0)/(1+GREATEST(")
  expect(text()).toContain('GREATEST(candidate.sparse_score,0)/(1+GREATEST(candidate.sparse_score,0))')
  await db.destroy()
})

it('looks at the mails the stored addresses name before it checks a person, never at every mail', async () => {
  const { db } = createRecordingKysely(() => [])
  const text = (contactIds: string[]) => sql`WITH ${recencyParticipantIdsQuery({ tenantId: id }, sql`em.from_email_norm = 'a@example.test'`,
    { addresses: ['a@example.test'], contactIds, accountIds: [id] })} SELECT 1`.compile(db).sql
  for (const source of ['email_message_correspondent_v1', 'email_message_recipient_v1', 'thread_participant'])
    expect(text([])).toContain(`public.${source}`)
  // The person check itself stays in place for every one of these mails.
  expect(text([])).toMatch(/em\.id = ANY\(ARRAY\([\s\S]*\)\)\s+AND em\.from_email_norm = 'a@example\.test'/)
  expect(text([])).not.toContain('email_contact_link')
  expect(text([id])).toContain('public.email_contact_link')
  await db.destroy()
})
