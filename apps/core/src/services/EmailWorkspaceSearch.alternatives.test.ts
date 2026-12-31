import { expect, it } from 'vitest'
import { sql, type CompiledQuery } from 'kysely'
import { createRecordingKysely } from '../tests/recording-kysely'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { emailSearchCandidates } from './EmailWorkspaceSearch'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'

async function compiled(alternatives?: string[], accounts?: string[]): Promise<CompiledQuery> {
  // The context statement and the maintained-document check answer with one row each.
  const { db } = createRecordingKysely(() => [{ tenant: tenantId, actor: userId, needle: 'x', maintained: true }] as never)
  const literal = alternatives?.join(' ') ?? 'Alpha Beta'
  try {
    const relation = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'owner', isPlatformAdmin: false } as never,
      () => emailSearchCandidates('complete', { executor: db, tenantId, userId, literal, alternatives, accounts } as never))
    return sql`${relation}`.compile(db)
  } finally { await db.destroy() }
}
const searches = (query: CompiledQuery) => query.sql.match(/sara_email_search_candidates_v2/g)?.length

it('searches every term on its own and never demands all words of all terms in one mail', async () => {
  const query = await compiled(['M&P Marketing', 'Magnus Kunrad', 'Magnus Kunrad'])
  expect(searches(query)).toBe(2)
  expect(query.sql).toContain('UNION ALL')
  expect(query.parameters).toEqual(expect.arrayContaining(['M&P Marketing', 'Magnus Kunrad']))
  expect(query.parameters).not.toContain('M&P Marketing Magnus Kunrad Magnus Kunrad')
})

it('limits the hits to the given mailboxes outside the indexed lookup', async () => {
  const account = '33333333-3333-4333-8333-333333333333'
  const query = await compiled(['Alpha'], [account])
  expect(query.sql).toMatch(/sara_email_search_candidates_v2\([^)]*'\{\}'::uuid\[\]/)
  expect(query.sql.trimEnd()).toMatch(/WHERE em\.source_account_id=ANY\(\$\d+::uuid\[\]\)$/)
  expect(query.parameters.at(-1)).toEqual([account])
})

it('keeps one literal as one search that needs all its words', async () => {
  const query = await compiled()
  expect(searches(query)).toBe(1)
  expect(query.parameters).toContain('Alpha Beta')
})
