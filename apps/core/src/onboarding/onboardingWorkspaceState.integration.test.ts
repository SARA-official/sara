import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'kysely'
import { createTestDb, id } from '../tests/heartbeat/test-fixtures'
import { initializeOnboardingRegistration, updateOnboardingProgress } from './onboardingWorkspaceState'

const db = createTestDb()
let scope: { tenantId: string; userId: string }

const stored = () => db.selectFrom('user_preferences').select(['ui_locale', 'additional_preferences'])
  .where('user_id', '=', scope.userId).executeTakeFirstOrThrow()

beforeEach(async () => {
  scope = { tenantId: id(), userId: id() }
  await sql`INSERT INTO auth.users (id) VALUES (${scope.userId}::uuid)`.execute(db)
})
afterAll(() => db.destroy())

describe('language of a new account', () => {
  it('starts setup and app in the language of the registration', async () => {
    expect(await initializeOnboardingRegistration(db, scope, 'de')).toMatchObject({ onboarding_locale: 'de' })
    expect((await stored()).ui_locale).toBe('de')
  })

  it('stays English without one', async () => {
    expect(await initializeOnboardingRegistration(db, scope)).toMatchObject({ onboarding_locale: 'en' })
    expect((await stored()).ui_locale).toBe('en')
  })

  it('leaves the app language of an existing account alone', async () => {
    await db.insertInto('user_preferences').values({ user_id: scope.userId, ui_locale: 'de' }).execute()
    await initializeOnboardingRegistration(db, scope, 'en')
    expect((await stored()).ui_locale).toBe('de')
  })

  it('takes German or English from the welcome page into the app, and no other language', async () => {
    await initializeOnboardingRegistration(db, scope, 'en')
    await updateOnboardingProgress(db, scope, { onboarding_locale: 'de' })
    expect((await stored()).ui_locale).toBe('de')
    expect(await updateOnboardingProgress(db, scope, { onboarding_locale: 'fr' })).toMatchObject({ onboarding_locale: 'fr' })
    expect((await stored()).ui_locale).toBe('de')
  })
})

describe('put-off steps', () => {
  it('keeps them, reopens them on request, and remembers the hidden card', async () => {
    await initializeOnboardingRegistration(db, scope, 'de')
    await db.updateTable('user_preferences').set({
      additional_preferences: sql`additional_preferences || '{"theme_note":"kept"}'::jsonb`,
    }).where('user_id', '=', scope.userId).execute()

    await updateOnboardingProgress(db, scope, { decisions: { connections: 'skipped' } })
    const skipped = await updateOnboardingProgress(db, scope, { decisions: { website: 'skipped' }, reminder_dismissed: true })
    expect(skipped).toMatchObject({ decisions: { connections: 'skipped', website: 'skipped' }, reminder_dismissed: true })

    const reopened = await updateOnboardingProgress(db, scope, { reopen_skipped: true })
    expect(reopened).toMatchObject({ decisions: { website: 'skipped' }, reminder_dismissed: true })
    expect(reopened.eligible && reopened.decisions.connections).toBeUndefined()
    expect((await stored()).additional_preferences).toMatchObject({ theme_note: 'kept' })
  })
})
