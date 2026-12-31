import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from './20260722_ai_budget_deepseek_prices_v2'

describe('SET-M12 post-alias DeepSeek price version', () => {
  it('prices only the canonical V4 model IDs after the provider alias cutoff', () => {
    expect(migrationSql).toContain("('deepseek-v4-flash', 'flash')")
    expect(migrationSql).toContain("('deepseek-v4-pro', 'pro')")
    expect(migrationSql).not.toContain("('deepseek-chat',")
    expect(migrationSql).not.toContain("('deepseek-reasoner',")
    expect(migrationSql).toContain("'2026-07-24T15:59:00Z'")
    expect(migrationSql).toContain("'2026-08-24T15:59:00Z'")
  })

  it('pins the official Flash and Pro input, cache-hit, output, and admission rates', () => {
    for (const sku of ['usage_total', 'input_tokens', 'cached_input_tokens', 'output_tokens']) {
      expect(migrationSql).toContain(sku)
    }
    for (const rate of ['280000', '140000', '2800', '870000', '435000', '3625']) {
      expect(migrationSql).toContain(rate)
    }
    expect(migrationSql).toContain("'deepseek-pricing-2026-07-22-post-alias-v4'")
    expect(migrationSql).toContain("'provider_public'")
  })

  it('is insert-only, repeat-safe, and forward-compensated on rollback', () => {
    expect(migrationSql).toContain('WHERE NOT EXISTS')
    expect(migrationSql).toContain('immutable DeepSeek v2 price seed verification failed')
    expect(migrationSql).not.toContain('ON COMMIT DROP')
    expect(migrationSql).toContain('DROP TABLE ai_pricing_seed_expected_v2')
    expect(migrationSql).not.toMatch(/\b(?:UPDATE|DELETE)\s+public\.ai_pricing_version/iu)
    expect(rollbackSql).not.toMatch(/\b(?:DELETE|DROP|TRUNCATE)\b/iu)
  })
})
