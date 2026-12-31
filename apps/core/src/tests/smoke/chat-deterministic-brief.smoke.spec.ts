import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'
import { parseIntent } from '../../coreengine/intents/parseIntent'
import { repositoryPath } from '../repositoryPath'

test('smoke: message words never map to a workspace intent', () => {
  for (const message_text of ["What's the latest emails and schedules?", "What's up today?"]) {
    const result = parseIntent({ message_text })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('MISSING_INTENT')
  }
})

test('smoke: canonical Chat contains no deterministic workspace fallback prose', async () => {
  const source = await readFile(repositoryPath('apps/core/src/routes/chat/stream.ts'), 'utf8')
  expect(source).not.toContain("I couldn't load the latest workspace emails/schedules right now")
})

test('smoke: tool selection keeps deterministic tsvector query invariants', async () => {
  const source = await readFile(
    repositoryPath('apps/core/src/services/AgenticEngineService.ts'),
    'utf8'
  )
  expect(source).toContain('websearch_to_tsquery')
  expect(source).toContain('ORDER BY rank DESC, tool_key ASC')
  expect(source).toContain("status = 'active'")
  expect(source).toContain('LIMIT 8')
})

test('smoke: prepared workspace tools are registered in catalog', async () => {
  const source = await readFile(repositoryPath('apps/core/src/tools/catalog.ts'), 'utf8')
  expect(source).toContain('workspace.latest_prepared_brief')
  expect(source).toContain('workspace.latest_prepared_emails')
  expect(source).toContain('workspace.latest_prepared_schedules')
})
