import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(
  resolve(process.cwd(), 'src/ai-runtime/usage/reconciliation/AIUsageReconciliationRepository.ts'),
  'utf8'
)

describe('KyselyAIUsageReconciliationRepository production boundaries', () => {
  it('matches only the explicit tenant, provider, credential alias, and provider request id', () => {
    expect(source).toContain(".where('attempt.tenant_id', '=', input.tenantId)")
    expect(source).toContain(".where('attempt.resolved_provider', '=', input.resolvedProvider)")
    expect(source).toContain(".where('outcome.provider_request_id', '=', input.providerRequestId)")
    expect(source).toContain("query.where('attempt.credential_id', '=', input.credentialAlias)")
    expect(source).toContain("query.where('attempt.credential_id', 'is', null)")
    expect(source).toContain('.limit(2)')
    expect(source).toContain(".selectFrom('tenant')")
    expect(source).toContain(".where('id', '=', tenantId)")
  })

  it('does not use model or time heuristics to disambiguate an exact identity', () => {
    const candidateMethod = source.slice(
      source.indexOf('async findExactAttemptCandidates'),
      source.indexOf('async appendProviderReportedCost')
    )
    expect(candidateMethod).not.toContain('reportedModel')
    expect(candidateMethod).not.toContain('occurredAt')
    expect(candidateMethod).not.toContain('started_at')
  })

  it('sets transaction-local platform context and writes costs through the immutable ledger', () => {
    expect(source).toContain("set_config('app.tenant_id', ${input.tenantId}, true)")
    expect(source).toContain("set_config('app.is_platform_admin', 'false', true)")
    expect(source).toContain('new KyselyAIUsageCostEventLedger(')
    expect(source).toMatch(/this\.db\s*\.transaction\(\)\s*\.execute/)
  })
})
