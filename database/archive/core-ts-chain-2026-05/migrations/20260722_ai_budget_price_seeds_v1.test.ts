import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260722_ai_budget_price_seeds_v1'

describe('SET-M12 immutable AI price seeds', () => {
  it('pins current DeepSeek exact models, protocol, SKUs, and bounded validity', () => {
    for (const model of [
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'deepseek-chat',
      'deepseek-reasoner',
    ]) {
      expect(migrationSql).toContain(model)
    }
    for (const sku of ['usage_total', 'input_tokens', 'cached_input_tokens', 'output_tokens']) {
      expect(migrationSql).toContain(sku)
    }
    expect(migrationSql).toContain("'deepseek_chat_completions'")
    expect(migrationSql).toContain("'2026-07-24T15:59:00Z'")
    expect(migrationSql).toContain("'provider_public'")
  })

  it('prices provider-control requests explicitly at zero instead of treating them as unknown', () => {
    expect(migrationSql).toContain("'provider-control-plane'")
    expect(migrationSql).toContain("'provider_control_plane'")
    expect(migrationSql).toContain("'request_count'")
    expect(migrationSql).toMatch(/'USD',\s*0,\s*1,/u)
  })

  it('is insert-only, repeat-safe for exact rows, and forward-compensated on rollback', () => {
    expect(migrationSql).toContain('WHERE NOT EXISTS')
    expect(migrationSql).toContain('immutable AI price seed verification failed')
    expect(migrationSql).not.toContain('ON COMMIT DROP')
    expect(migrationSql).toContain('DROP TABLE ai_pricing_seed_expected')
    expect(migrationSql).not.toMatch(/\b(?:UPDATE|DELETE)\s+public\.ai_pricing_version/iu)
    expect(rollbackSql).not.toMatch(/\b(?:DELETE|DROP|TRUNCATE)\b/iu)
  })
})
