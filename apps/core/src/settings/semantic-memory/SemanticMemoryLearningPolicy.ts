import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { EffectiveSettingsService } from '../EffectiveSettingsService'
import { SEMANTIC_MEMORY_SOURCES_SETTING_KEY, semanticMemorySourceSettingsSchema } from './contracts'

/** Request-scoped effective resolution: changes apply to the next write without a restart. */
export async function semanticMemoryLearningAllowed(
  db: Kysely<Database>, tenantId: string,
  source: 'chat_statements' | 'research_results', explicitlyRequested = false,
): Promise<boolean> {
  const resolved = await new EffectiveSettingsService(db).resolve({
    tenantId, key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
  })
  const settings = semanticMemorySourceSettingsSchema.parse(resolved.value)
  return settings.enabled && (source !== 'chat_statements' || settings.chat.enabled) &&
    (settings.learning[source] === 'always' ||
      (settings.learning[source] === 'ask' && explicitlyRequested))
}

/** The post-answer pass uses the same source settings, including the old-mail model brake. */
export async function memoryPassExternalLearningAllowed(db: Kysely<Database>, input: {
  tenantId: string; source: 'mail' | 'document' | 'web' | 'tool'; sourceAt: Date; explicitlyRequested: boolean
}) {
  const settings = semanticMemorySourceSettingsSchema.parse((await new EffectiveSettingsService(db).resolve({
    tenantId: input.tenantId, key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY })).value)
  if (!settings.enabled) return false
  if (input.source === 'document') return settings.learning.documents === 'on'
  if (input.source === 'mail') {
    if (!settings.email.enabled) return false
    const cutoff = settings.email.defaultHistoryStartAt
    const old = cutoff && input.sourceAt.getTime() < Date.parse(cutoff)
    return old ? settings.learning.mail_before_start === 'without_model' && input.explicitlyRequested
      : settings.learning.mail_new === 'on'
  }
  return settings.learning.research_results === 'always' ||
    settings.learning.research_results === 'ask' && input.explicitlyRequested
}
