import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('chat context exclusion migration contract', () => {
  it('adds enabled-by-default context audit columns to existing chat messages', () => {
    const migrationsDir = [
      join(process.cwd(), '../../database/archive/core-ts-chain-2026-05/migrations'),
      join(process.cwd(), 'database/archive/core-ts-chain-2026-05/migrations'),
    ].find((candidate) => existsSync(candidate))
    if (!migrationsDir) {
      throw new Error('Could not locate apps/core migrations directory')
    }
    const migrationSource = readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.ts'))
      .map((file) => readFileSync(join(migrationsDir, file), 'utf8'))
      .join('\n')

    expect(migrationSource).toMatch(/chat_messages[\s\S]*ai_context_enabled/i)
    expect(migrationSource).toMatch(
      /ai_context_enabled[\s\S]{0,160}(?:boolean|bool)[\s\S]{0,160}default\s+true/i
    )
    expect(migrationSource).toMatch(/ai_context_toggled_at/i)
    expect(migrationSource).toMatch(/ai_context_toggled_by/i)
  })
})
