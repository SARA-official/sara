import { readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * A message catalogue as the tests render it, read from disk (as the chat tests do) instead of
 * imported: feature code, tests included, never imports `messages/**` directly.
 */
export function catalogue(name: 'crm' | 'knowledge', locale: 'en' | 'de' = 'en') {
  return JSON.parse(
    readFileSync(path.resolve(process.cwd(), `messages/${locale}/${name}.json`), 'utf8')
  ) as Record<string, unknown>
}
