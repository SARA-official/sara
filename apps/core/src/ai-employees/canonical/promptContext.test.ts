import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  Kysely,
  DummyDriver,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import {
  formatCanonicalAgentLocalDateTime,
  renderCanonicalPromptTime,
  loadCanonicalPromptContext,
  loadCanonicalWorkspaceIdentityBlock,
  renderCanonicalPromptContext,
  resolveCanonicalPromptTemporalContext,
} from './promptContext'
import { renderCanonicalAgentPrompt } from './sources/task/prompt'
import { renderCanonicalAgentChorePrompt } from './sources/chore/prompt'
import { renderCanonicalAgentResearchPrompt } from './sources/research/prompt'
const identity = vi.hoisted(() => vi.fn())
vi.mock('../../services/OwnIdentityService', () => ({
  ownIdentityService: { getWorkspaceIdentityBlock: identity },
}))

function preferencesDb(row: Record<string, unknown>) {
  const queries: any[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: any) => {
      queries.push(query)
      return { rows: [row] }
    },
    streamQuery: async function* () {},
  })
  const db = new Kysely<any>({
    dialect: {
      createDriver: () => driver,
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}
const instant = '2026-10-17T09:00:00.000Z'
const context = {
  user_language: { primary_language: 'de', ui_locale: 'en' },
  temporal_context: { time_zone: 'Europe/Vienna', source: 'settings' as const },
  workspace_identity_block: '<workspace_identity>canonical verified identity</workspace_identity>',
}

describe('shared named prompt language/timezone/identity context', () => {
  it.each([
    ['2026-10-23T22:40:43Z', 'Samstag, 24.10.2026', '2026-10-24 00:40:43 GMT+02:00'],
    ['2026-10-25T00:30:00Z', 'Sonntag, 25.10.2026', '2026-10-25 02:30:00 GMT+02:00'],
    ['2026-10-25T01:30:00Z', 'Sonntag, 25.10.2026', '2026-10-25 02:30:00 GMT+01:00'],
    ['2026-10-25T23:30:00Z', 'Montag, 26.10.2026', '2026-10-26 00:30:00 GMT+01:00'],
  ])('names the local weekday from the same instant/zone across the Vienna DST change: %s', (at, human, local) => {
    const output = renderCanonicalPromptTime(context, at).join('\n')
    expect(output).toContain(`<local_date_human>${human}</local_date_human>`)
    expect(output).toContain(`<local_datetime>${local}</local_datetime>`)
  })
  it('uses the verified primary language, then UI locale, without failing on an invalid preference', () => {
    const at = '2026-10-24T12:00:00Z'
    const render = (primary_language: string | null, ui_locale: string | null) =>
      renderCanonicalPromptTime({ ...context, user_language: { primary_language, ui_locale } }, at).join('\n')
    expect(render('en', 'de')).toContain('<local_date_human>Saturday, 10/24/2026</local_date_human>')
    expect(render(null, 'fr-FR')).toContain('<local_date_human>samedi 24/10/2026</local_date_human>')
    expect(render('bad_locale', 'de')).toContain('<local_date_human>Samstag, 24.10.2026</local_date_human>')
    expect(render(null, null)).toContain('<local_date_human>Saturday, 10/24/2026</local_date_human>')
  })
  beforeEach(() => {
    identity.mockReset()
    identity.mockResolvedValue(context.workspace_identity_block)
  })
  it('loads tenant-scoped verified preferences and canonical identity with the exact auth actor', async () => {
    const { db, queries } = preferencesDb({
      primary_language: ' DE ',
      ui_locale: ' EN ',
      settings_time_zone: 'Europe/Vienna',
    })
    const result = await loadCanonicalPromptContext(db, {
      tenantId: 'tenant-a',
      userId: 'auth-a',
      browserTimeZone: 'America/New_York',
    })
    expect(result).toEqual(context)
    expect(identity).toHaveBeenCalledWith('tenant-a', 'auth-a')
    expect(queries).toHaveLength(1)
    expect(queries[0].parameters).toEqual(['tenant-a', 'auth-a', 'auth-a'])
    expect(queries[0].sql).toContain('profile.tenant_id = $1')
    expect(queries[0].sql).toContain('preferences.user_id = profile.user_id')
    await db.destroy()
  })
  it('does not query preferences or workspace identity without a human actor', async () => {
    const { db, queries } = preferencesDb({
      primary_language: 'private',
      settings_time_zone: 'private',
    })
    const result = await loadCanonicalPromptContext(db, { tenantId: 'tenant-a', userId: null })
    expect(result.user_language).toEqual({ primary_language: null, ui_locale: null })
    expect(result.workspace_identity_block).toBeNull()
    expect(queries).toEqual([])
    expect(identity).not.toHaveBeenCalled()
    await db.destroy()
  })
  it('preserves validated timezone precedence and visible fallback source', () => {
    expect(
      resolveCanonicalPromptTemporalContext({
        settingsTimeZone: 'Europe/Vienna',
        browserTimeZone: 'America/New_York',
        serverTimeZone: 'UTC',
      })
    ).toEqual({ time_zone: 'Europe/Vienna', source: 'settings' })
    expect(
      resolveCanonicalPromptTemporalContext({
        settingsTimeZone: 'invalid',
        browserTimeZone: 'America/New_York',
        serverTimeZone: 'UTC',
      })
    ).toEqual({ time_zone: 'America/New_York', source: 'browser' })
    expect(
      resolveCanonicalPromptTemporalContext({
        settingsTimeZone: 'invalid',
        browserTimeZone: null,
        serverTimeZone: 'UTC',
      })
    ).toEqual({ time_zone: 'UTC', source: 'server_fallback' })
  })
  it('keeps identity failures unknown rather than invented or fatal', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    identity.mockRejectedValueOnce(new Error('private diagnostic not for prompt'))
    expect(await loadCanonicalWorkspaceIdentityBlock('tenant-a', 'auth-a')).toBeNull()
    expect(JSON.stringify(log.mock.calls)).not.toContain('private diagnostic')
    log.mockRestore()
  })
  it('renders language priority, local time and canonical completeness markers without duplicating personality rules', () => {
    const rendered = renderCanonicalPromptContext(context, instant)
    expect(rendered).toContain('<primary_language>de</primary_language>')
    expect(rendered).toContain(
      'fresh-message language, else primary_language then ui_locale; preserve persisted content.'
    )
    expect(rendered).toContain('<time_zone>Europe/Vienna</time_zone>')
    expect(rendered).toContain('11:00:00 GMT+02:00')
    expect(rendered).toContain(context.workspace_identity_block)
    expect(rendered).not.toContain('Speak in active first person')
    const escaped = renderCanonicalPromptContext(
      { ...context, user_language: { primary_language: '<override>&', ui_locale: null } },
      instant
    )
    expect(escaped).toContain('&lt;override&gt;&amp;')
    expect(escaped).not.toContain('<override>')
  })
  it('carries source-time presentation rules without changing instants, quotes or unzoned dates', () => {
    const rendered = renderCanonicalPromptTime(context, instant).join('\n')
    expect(rendered).toContain('<time_zone>Europe/Vienna</time_zone>')
    expect(rendered).toContain('interpret Z as UTC and explicit offsets as absolute instants')
    expect(rendered).toContain('daylight-saving rules at the source date, not the current clock offset')
    expect(rendered).toContain('Never present UTC clock digits as local time')
    expect(rendered).toContain('use and label that zone explicitly')
    expect(rendered).toContain('Do not infer a zone for unzoned calendar text or convert date-only values')
    expect(rendered).toContain('Preserve quoted source wording and original absolute instants/offsets')
    // Source-date conversion uses existing Intl behavior, not a fixed current offset.
    expect(formatCanonicalAgentLocalDateTime('2026-10-17T06:47:46.000Z', 'Europe/Vienna'))
      .toBe('2026-10-17 08:47:46 GMT+02:00')
    expect(formatCanonicalAgentLocalDateTime('2026-01-17T06:47:46.000Z', 'Europe/Vienna'))
      .toBe('2026-01-17 07:47:46 GMT+01:00')
    expect(formatCanonicalAgentLocalDateTime('2026-10-17T06:47:46.000Z', 'unknown'))
      .toBe('2026-10-17T06:47:46.000Z')
  })

  it('carries the same three blocks once through task, chore and research renderers', () => {
    const base: any = {
      loadedAt: new Date(instant),
      tenantId: 'tenant-a',
      taskId: 'task-a',
      prompt_context: context,
      agent: { name: 'SARA' },
      currentInteraction: null,
      policy: null,
      task: { id: 'task', title: 'Current request', description: '' },
      availableAgents: [],
      childTasks: [],
      subtasks: [],
      comments: [],
      history: [],
      results: [],
      sessionRuns: [],
      sessionAsks: [],
      sessionContextBlocks: [],
      tool_capabilities: {},
      chore: {
        id: 'chore',
        agent_id: 'agent',
        agent_loop_version: 'canonical',
        title: 'Current request',
        description: '',
      },
      dispatch: {
        id: 'dispatch',
        owner_employee_id: 'agent',
        root_session_id: 'root',
        parent_session_id: 'parent',
        objective: 'Current request',
        context_refs_json: [],
        evidence_refs_json: [],
        budget_reserved_json: {},
        expected_output_schema_json: {},
        deadline_at: new Date(instant),
      },
      result: null,
    }
    for (const render of [
      renderCanonicalAgentPrompt,
      renderCanonicalAgentChorePrompt,
      renderCanonicalAgentResearchPrompt,
    ]) {
      const output = render({ context: base } as any)
      expect(output.match(/<response_language /g)).toHaveLength(1)
      expect(output.match(/<current_time_context /g)).toHaveLength(1)
      expect(output.match(/<workspace_identity>/g)).toHaveLength(1)
      expect(output).toContain('<primary_language>de</primary_language>')
      expect(output).toContain('<time_zone>Europe/Vienna</time_zone>')
      expect(output).toContain('<local_date_human>Samstag, 17.10.2026</local_date_human>')
    }
  })
})
