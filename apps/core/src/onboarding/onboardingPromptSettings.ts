import { z } from 'zod'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { PlatformControlSettingsService } from '../settings/PlatformControlSettingsService'

export const onboardingPromptSettingKey = 'onboarding.prompt'

export const defaultOnboardingPrompt = [
  'Help the person set up SARA and answer their questions naturally. Welcome them warmly and briefly when they first introduce themselves.',
  'Use the actual conversation. Explain the current choices and continue the setup at their pace, in their preferred language.',
].join('\n')

export const onboardingPromptValue = z.string().trim().min(1)

export async function readOnboardingPromptSettings(db: Kysely<Database> = getDatabase()) {
  const record = await new PlatformControlSettingsService(db).get<{ prompt: string }>(onboardingPromptSettingKey)
  return {
    prompt: record ? onboardingPromptValue.parse(record.value.prompt) : defaultOnboardingPrompt,
    revision: record?.revision ?? 0,
  }
}
