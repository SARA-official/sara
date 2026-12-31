import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import type { Database } from '../config/database'
import { createTestDb } from '../tests/heartbeat/test-fixtures'
import { EmailTriageService } from './EmailTriageService'
import { HatMailSuggestionService } from './HatMailSuggestionService'
import { EmailRetrievalGatewayService } from './retrieval/EmailRetrievalGatewayService'
import { executeCanonicalAgentEmailTool } from '../ai-employees/canonical/tools/executor/emailTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const accountId = '33333333-3333-4333-8333-333333333333'

// Capture the actual service statements, then evaluate their tsquery expressions on isolated
// PostgreSQL. This avoids seeding mail, invoking providers, or merely reproducing SQL in a mock.
function recordingDb() {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: query.sql.includes('SELECT ia.id\n') ? [{ id: accountId }] : [] }
    },
    // eslint-disable-next-line require-yield
    streamQuery: async function* () { throw new Error('No streaming expected') },
  }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('mail word searches fold umlauts like the indexed search_vector', () => {
  let postgres: Kysely<Database>
  beforeAll(() => { postgres = createTestDb() })
  afterAll(async () => { await postgres?.destroy() })

  for (const place of ['triage', 'suggestion', 'legacy', 'window'] as const) {
    it.each([
      ['jörg', 'jorg'], ['jorg', 'jörg'],
      ['böhm', 'bohm'], ['bohm', 'böhm'],
      ['grüße', 'grusse'], ['grusse', 'grüße'],
    ])(`${place}: query %s matches indexed text %s`, async (word, text) => {
      const { db, queries } = recordingDb()
      try {
        if (place === 'triage') {
          const service = new EmailTriageService(db)
          await (service as any).resolveLexicalSignals({
            tenant_id: tenantId, email_message_id: accountId, subject: text,
          }, {
            ...service.getDefaultSettings(), lexical_scoring_enabled: true,
            lexical_terms_marketing: [word], lexical_terms_noreply: [],
            lexical_terms_action_pressure: [],
          })
        } else if (place === 'suggestion') {
          const service = Object.create(HatMailSuggestionService.prototype)
          service.db = db
          await service.computeTsRankBoost({
            tenantId, userId, accountIds: [accountId], since: null, terms: [word],
          })
        } else if (place === 'legacy') {
          const data = {
            query_text: word, must_all_terms: [], exclude_terms: [word], filters: {},
            order_by: 'relevance', return_format: 'page', page_size: 10, limit: 10,
          }
          const result = await executeCanonicalAgentEmailTool({
            input: { tenantId, userId, agentId: 'agent-1', toolName: 'email_message_search', payload: data },
            db, parsed: { data },
          } as any)
          expect(JSON.parse(result!)).not.toHaveProperty('error_code')
        } else {
          const service = new EmailRetrievalGatewayService(db)
          await (service as any).loadWindowedCandidateIds({
            tenantId, mailboxUserId: userId, sourceAccountIds: [accountId], queryTerms: [word],
            candidateOffset: 0, candidateLimit: 10, newestMessagesPerMailbox: 100,
          })
        }

        const query = queries.find((candidate) => candidate.sql.includes('search_vector'))
        expect(query).toBeDefined()
        const expressions = [...query!.sql.matchAll(
          /((?:websearch_to|plainto)_tsquery\('simple', public\.unaccent\(\$(\d+)\)\))/g
        )]
        const expectedMinimum = place === 'suggestion' ? 2 : place === 'legacy' ? 3 : 1
        expect(expressions.length).toBeGreaterThanOrEqual(expectedMinimum)
        // Every tsquery call in this service statement must fold; rank and exclusions count too.
        expect(expressions).toHaveLength(
          [...query!.sql.matchAll(/(?:websearch_to|plainto)_tsquery\(/g)].length
        )
        if (place === 'legacy') {
          expect(query!.sql).toContain("NOT (em.search_vector @@ websearch_to_tsquery('simple', public.unaccent(")
        }
        expect(query!.sql).not.toMatch(/unaccent\([^)]*search_vector/)
        for (const [expression, , parameterIndex] of expressions) {
          const term = query!.parameters[Number(parameterIndex) - 1]
          expect(term).toContain(word)
          const predicate = expression.replace(/\$\d+/g, '$2')
          // Same indexed-text expression as email_message_set_search_vector; no new index.
          for (const [document, expected] of [[text, true], ['unrelated', false]] as const) {
            const proof = await postgres.executeQuery(CompiledQuery.raw<{ hit: boolean }>(
              `SELECT to_tsvector('simple', public.unaccent($1)) @@ ${predicate} AS hit`,
              [document, term]
            ))
            expect(proof.rows[0].hit).toBe(expected)
          }
        }
      } finally {
        await db.destroy()
      }
    })
  }
})
