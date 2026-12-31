import Fastify from 'fastify'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type PreferenceRow = Record<string, unknown> & { user_id: string }

const testState = vi.hoisted(() => ({
  preferences: null as PreferenceRow | null,
  profileLanguage: 'de-AT' as string | null,
  profileWrites: 0,
}))

class PreferencesQuery {
  private operation: 'select' | 'update' | 'insert' | 'upsert' = 'select'
  private payload: PreferenceRow | Record<string, unknown> | null = null

  select(): this {
    return this
  }

  update(payload: Record<string, unknown>): this {
    this.operation = 'update'
    this.payload = payload
    return this
  }

  insert(payload: PreferenceRow): this {
    this.operation = 'insert'
    this.payload = payload
    return this
  }

  upsert(payload: PreferenceRow): this {
    this.operation = 'upsert'
    this.payload = payload
    return this
  }

  eq(): this {
    return this
  }

  async maybeSingle() {
    if (this.operation === 'update' && testState.preferences) {
      testState.preferences = { ...testState.preferences, ...this.payload }
    }
    return { data: testState.preferences ? { ...testState.preferences } : null, error: null }
  }

  async single() {
    if (this.operation === 'insert' || this.operation === 'upsert') {
      testState.preferences = { ...(this.payload as PreferenceRow) }
    }
    return { data: testState.preferences ? { ...testState.preferences } : null, error: null }
  }
}

vi.mock('../../lib/auth', () => ({
  getSupabaseServiceClient: () => ({
    from: (table: string) => {
      if (table === 'user_preferences') return new PreferencesQuery()
      if (table === 'user_profiles') testState.profileWrites += 1
      throw new Error(`Unexpected table access: ${table}`)
    },
  }),
}))

vi.mock('../../middleware/auth', () => {
  const requireAuth = async (request: {
    user?: { id: string; email: string; tenant_id: null }
    tenantId?: string | null
  }) => {
    request.user = {
      id: '11111111-1111-4111-8111-111111111111',
      email: 'user@example.test',
      tenant_id: null,
    }
    request.tenantId = null
  }
  return {
    requireAuth,
    requirePlatformAdmin: vi.fn(),
    setProtectedResponseNoStore: vi.fn(),
    isPlatformAdmin: () => false,
    isTenantAdmin: () => false,
  }
})

vi.mock('../../services/TenantSettingsService', () => ({
  tenantSettingsService: {
    getSetting: vi.fn().mockResolvedValue(null),
    upsertSetting: vi.fn(),
  },
}))

import { userRoutes } from '../user'

const USER_ID = '11111111-1111-4111-8111-111111111111'
const migrationPath = join(
  process.cwd(),
  '../../database/forward/migrations/20260807000000_add_user_preferences_ui_locale.sql'
)

async function createServer() {
  const server = Fastify()
  await server.register(userRoutes, { prefix: '/api/user' })
  return server
}

function completePreferences(overrides: Record<string, unknown> = {}): PreferenceRow {
  return {
    user_id: USER_ID,
    theme: 'system',
    density: 'comfortable',
    ui_locale: 'en',
    email_notifications_enabled: true,
    push_notifications_enabled: false,
    notification_frequency: 'immediate',
    auto_archive_completed_tasks: true,
    task_reminder_hours: 24,
    week_start_day: 'monday',
    show_weekends: true,
    ...overrides,
  }
}

describe('user preferences locale contract', () => {
  let server: Awaited<ReturnType<typeof createServer>>

  beforeEach(async () => {
    testState.preferences = null
    testState.profileLanguage = 'de-AT'
    testState.profileWrites = 0
    server = await createServer()
  })

  afterEach(async () => {
    await server.close()
  })

  it('returns ui_locale for an existing row', async () => {
    testState.preferences = completePreferences({ ui_locale: 'de' })

    const response = await server.inject({ method: 'GET', url: '/api/user/preferences' })

    expect(response.statusCode).toBe(200)
    expect(response.json().data.ui_locale).toBe('de')
  })

  it('returns the default ui_locale when no row exists', async () => {
    const response = await server.inject({ method: 'GET', url: '/api/user/preferences' })

    expect(response.statusCode).toBe(200)
    expect(response.json().data.ui_locale).toBe('en')
  })

  it.each(['de', 'en'])('persists a valid ui_locale value: %s', async (uiLocale) => {
    testState.preferences = completePreferences()

    const response = await server.inject({
      method: 'PATCH',
      url: '/api/user/preferences',
      payload: { ui_locale: uiLocale },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().data.ui_locale).toBe(uiLocale)
    expect(testState.preferences?.ui_locale).toBe(uiLocale)
  })

  it('returns the canonical locale error for an unsupported locale', async () => {
    const response = await server.inject({
      method: 'PATCH',
      url: '/api/user/preferences',
      payload: { ui_locale: 'fr' },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('PREFERENCES_INVALID_UI_LOCALE')
  })

  it('rejects a null locale', async () => {
    const response = await server.inject({
      method: 'PATCH',
      url: '/api/user/preferences',
      payload: { ui_locale: null },
    })

    expect(response.statusCode).toBe(400)
    expect(response.json().error.code).toBe('PREFERENCES_INVALID_UI_LOCALE')
  })

  it('does not reset omitted fields during a partial PATCH', async () => {
    testState.preferences = completePreferences({
      theme: 'light',
      density: 'compact',
      ui_locale: 'de',
      week_start_day: 'sunday',
    })

    const response = await server.inject({
      method: 'PATCH',
      url: '/api/user/preferences',
      payload: { theme: 'dark' },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().data).toMatchObject({
      theme: 'dark',
      density: 'compact',
      ui_locale: 'de',
      week_start_day: 'sunday',
    })
  })

  it('encodes the frozen German profile-language backfill rule', () => {
    const migration = readFileSync(migrationPath, 'utf8')
    expect(migration).toContain("lower(coalesce(profile.language, '')) LIKE 'de%'")
    expect(migration).toContain("THEN 'de'")
  })

  it('encodes the frozen English fallback for null profile language', () => {
    const migration = readFileSync(migrationPath, 'utf8')
    expect(migration).toContain("ELSE 'en'")
    expect(migration).toContain('WHERE ui_locale IS NULL')
  })

  it('does not write user_profiles when ui_locale changes', async () => {
    testState.preferences = completePreferences()

    const response = await server.inject({
      method: 'PATCH',
      url: '/api/user/preferences',
      payload: { ui_locale: 'de' },
    })

    expect(response.statusCode).toBe(200)
    expect(testState.profileWrites).toBe(0)
    expect(testState.profileLanguage).toBe('de-AT')
  })

  it('rejects spacious writes and normalizes a legacy stored value without rewriting it', async () => {
    testState.preferences = completePreferences({ density: 'spacious' })

    const getResponse = await server.inject({ method: 'GET', url: '/api/user/preferences' })
    expect(getResponse.statusCode).toBe(200)
    expect(getResponse.json().data.density).toBe('comfortable')
    expect(testState.preferences.density).toBe('spacious')

    const patchResponse = await server.inject({
      method: 'PATCH',
      url: '/api/user/preferences',
      payload: { density: 'spacious' },
    })
    expect(patchResponse.statusCode).toBe(400)
  })
})
