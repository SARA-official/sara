import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { normalizeCanonicalAgentChatUserLanguage } from './context'

describe('canonical Chat server-verified language context', () => {
  it('normalizes the profile language and UI locale without inferring from message text', () => {
    expect(
      normalizeCanonicalAgentChatUserLanguage({
        primaryLanguage: ' DE ',
        uiLocale: 'en',
      })
    ).toEqual({ primary_language: 'de', ui_locale: 'en' })
    expect(
      normalizeCanonicalAgentChatUserLanguage({ primaryLanguage: null, uiLocale: undefined })
    ).toEqual({ primary_language: null, ui_locale: null })
  })

  it('loads both values from the authenticated user rows within the active tenant', async () => {
    const source = await readFile(
      path.resolve(process.cwd(), 'src/ai-employees/canonical/sources/chat/context.ts'),
      'utf8'
    )
    const shared = await readFile(
      path.resolve(process.cwd(), 'src/ai-employees/canonical/promptContext.ts'),
      'utf8'
    )
    const loader = shared.slice(
      shared.indexOf('async function loadCanonicalPromptPreferences'),
      shared.indexOf('export async function loadCanonicalWorkspaceIdentityBlock')
    )

    expect(loader).toContain('profile.language AS primary_language')
    expect(loader).toContain('preferences.ui_locale')
    expect(loader).toContain('WHERE profile.tenant_id = ${tenantId}')
    expect(loader).toContain('profile.user_id = ${requestedByUserId}')
    expect(source).toContain('user_language: userPreferences.user_language')
  })
})
