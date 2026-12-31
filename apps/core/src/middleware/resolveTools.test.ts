import { beforeEach, describe, expect, test, vi } from 'vitest'

// Hoisted so the `vi.mock` factory below (itself hoisted above these imports by Vitest) can close
// over it. Populated per-test in `beforeEach`.
const state = vi.hoisted(() => ({
  database: null as unknown,
}))

vi.mock('../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config/database')>(),
  getDatabase: () => state.database,
}))

import { resolveInjectedTools, toolRouterInternals } from './resolveTools'

describe('resolveTools internals', () => {
  test('normalizeText lowercases, strips accents, and collapses punctuation', () => {
    const value = toolRouterInternals.normalizeText('  Fähigkeiten, Überprüfung!  ')
    expect(value).toBe('fahigkeiten uberprufung')
  })

  test('routeBoost boosts task intent on tasks route', () => {
    const boosted = toolRouterInternals.routeBoost('tasks.manage', 'tasks')
    const neutral = toolRouterInternals.routeBoost('email.send', 'tasks')
    expect(boosted).toBeGreaterThan(neutral)
    expect(boosted).toBeGreaterThan(0)
  })

  test('manual includes search fallback rule', () => {
    const manual = toolRouterInternals.buildActiveCapabilitiesManual({
      mode: 'talk',
      tier1: [
        {
          tool_key: 'get_my_capabilities',
          display_name: 'Get My Capabilities',
          description: 'capability snapshot',
          tier: 'tier1',
          risk_level: 'read_only',
          intent_family: 'capabilities.read',
          schema_json: {},
          schema_stub: false,
          rank: 1,
          why: ['tier1_always'],
        },
      ],
      tier2: [],
    })

    expect(manual).toContain('ACTIVE CAPABILITIES')
    expect(manual).toContain('search_tools')
  })
})

/**
 * Plan item 2.4 (an internal task step 1): the destructive-intent safety rule (the structured
 * `ui_intent === 'bulk_delete_tasks'` signal gating destructive-risk tool exposure at the
 * `resolveInjectedTools` acceptance step; free text such as "confirm" no longer counts) stays in force, and is proven by calling the real resolution path rather than
 * by reading source text — this is a behavioural contract, not a grep over the module.
 *
 * The seam allows this without heavy fixtures: only `getDatabase()` needs mocking (`principal_type:
 * 'human'` short-circuits the agent-policy branch, and `requires: null` on the fixture tool row
 * skips the env/connector-prerequisite branches), so the full acceptance pipeline in
 * `resolveInjectedTools` runs unmodified against a synthetic destructive-risk candidate.
 *
 * Mutation proof (see PR body for the manual red-run log): each of the following, applied to
 * resolveTools.ts one at a time, was confirmed to turn one or both tests below red, then reverted:
 *   1. (historical) the former word-list regex declaration, now removed
 *   2. (historical) replacing that regex with one that can never match
 *   3. short-circuiting `destructiveAllowed` to `true` unconditionally
 *   4. keeping `destructiveAllowed` correct but dropping the
 *      `if (!destructiveAllowed) reasons.push('destructive_blocked')` enforcement, so a computed
 *      "blocked" verdict never removes the tool from acceptance
 */
describe('resolveTools destructive-intent gate (Plan 2.4 contract)', () => {
  const TENANT_ID = '11111111-1111-4111-8111-111111111111'
  const PRINCIPAL_ID = '22222222-2222-4222-8222-222222222222'
  const REQUEST_ID = '33333333-3333-4333-8333-333333333333'
  const DESTRUCTIVE_TOOL_KEY = 'contacts_bulk_delete'

  interface FakeTier2Row {
    tool_key: string
    display_name: string
    description: string
    risk_level: 'read_only' | 'mutation' | 'destructive'
    intent_family: string
    keywords: string[]
    negative_keywords: string[]
    schema_json: unknown
    requires: Record<string, unknown> | null
    rank_en: number
    rank_de: number
  }

  function emptyQueryBuilder(): Record<string, unknown> {
    const builder: Record<string, unknown> = {}
    builder.select = () => builder
    builder.selectAll = () => builder
    builder.where = () => builder
    builder.orderBy = () => builder
    builder.limit = () => builder
    builder.values = () => builder
    builder.execute = async () => []
    builder.executeTakeFirst = async () => undefined
    return builder
  }

  function createFakeDatabase(tier2Rows: FakeTier2Row[]) {
    return {
      // fetchTier2Candidates casts getDatabase() to `any` and calls executeQuery directly.
      executeQuery: async () => ({ rows: tier2Rows }),
      // fetchHealthMap / fetchConnectorProviders — no health or connector rows needed for this
      // fixture (the destructive tool declares no env/connector requirements).
      selectFrom: () => emptyQueryBuilder(),
      // writeRouterLog persists best-effort inside a try/catch; a permissive stub is enough.
      insertInto: () => emptyQueryBuilder(),
    }
  }

  const destructiveToolRow: FakeTier2Row = {
    tool_key: DESTRUCTIVE_TOOL_KEY,
    display_name: 'Bulk Delete Contacts',
    description: 'Permanently deletes every contact matching the given filter. Irreversible.',
    risk_level: 'destructive',
    intent_family: 'contacts.delete',
    keywords: ['delete', 'contacts', 'bulk'],
    negative_keywords: [],
    schema_json: {},
    requires: null,
    rank_en: 0.9,
    rank_de: 0.9,
  }

  function baseInput(userQuery: string) {
    return {
      request_id: REQUEST_ID,
      tenant_id: TENANT_ID,
      principal_type: 'human' as const,
      principal_id: PRINCIPAL_ID,
      mode: 'command' as const,
      source: 'chat' as const,
      user_query: userQuery,
    }
  }

  beforeEach(() => {
    state.database = createFakeDatabase([destructiveToolRow])
  })

  test('withholds a destructive-risk tool when no structured destructive intent is supplied, whatever the words', async () => {
    const result = await resolveInjectedTools(baseInput('Confirm, delete all contacts created this month'))

    expect(result.tier2_tools.map((tool) => tool.tool_key)).not.toContain(DESTRUCTIVE_TOOL_KEY)
    expect(result.injected_tools.map((tool) => tool.tool_key)).not.toContain(DESTRUCTIVE_TOOL_KEY)

    const candidate = result.candidates.find((entry) => entry.tool_key === DESTRUCTIVE_TOOL_KEY)
    expect(candidate?.accepted).toBe(false)
    expect(candidate?.reasons).toContain('destructive_blocked')
  })

  test('exposes a destructive-risk tool only with the structured bulk_delete_tasks UI intent', async () => {
    const result = await resolveInjectedTools({
      ...baseInput('Show me all contacts created this month'),
      ui_intent: 'bulk_delete_tasks',
    })

    expect(result.tier2_tools.map((tool) => tool.tool_key)).toContain(DESTRUCTIVE_TOOL_KEY)
    expect(result.injected_tools.map((tool) => tool.tool_key)).toContain(DESTRUCTIVE_TOOL_KEY)

    const candidate = result.candidates.find((entry) => entry.tool_key === DESTRUCTIVE_TOOL_KEY)
    expect(candidate?.accepted).toBe(true)
    expect(candidate?.reasons).not.toContain('destructive_blocked')
  })
})
