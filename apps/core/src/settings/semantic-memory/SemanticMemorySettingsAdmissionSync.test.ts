import { describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS } from './contracts'
import { SemanticMemorySettingsAdmissionSync, semanticMemorySettingsMailRules } from './SemanticMemorySettingsAdmissionSync'

describe('settings-derived mail admission', () => {
  it('uses the saved values for both directions and excludes standalone thread extraction', () => {
    const settings = { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS, email: {
      ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.email, enabled: true,
      defaultHistoryStartAt: '2024-02-03T04:05:06.000Z', includeThreadContext: true,
      includeAttachments: true, defaultProcessingPolicy: 'local_only' as const,
    } }
    const rules = semanticMemorySettingsMailRules(settings, true)
    expect(rules).toHaveLength(4)
    expect(rules.some(rule => rule.selector.sourceFamily === 'email_thread')).toBe(false)
    expect(new Set(rules.filter(rule => rule.selector.sourceFamily === 'email_message')
      .map(rule => rule.selector.direction))).toEqual(new Set(['inbound', 'outbound']))
    for (const { overrides } of rules) expect(overrides).toMatchObject({
      enabled: true, historyStartAt: settings.email.defaultHistoryStartAt,
      includeThreadContext: true, includeAttachments: true, processingPolicy: 'local_only',
    })
    expect(rules.every(rule => (rule.overrides.attachmentMimeAllowlist?.length ?? 0) > 0)).toBe(true)
  })
  it('disables all mail rules with the global switch and preserves an unbounded saved start', () => {
    const settings = { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS, enabled: false,
      email: { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.email, enabled: true } }
    expect(semanticMemorySettingsMailRules(settings, true).every(rule =>
      !rule.overrides.enabled && rule.overrides.historyStartAt === null)).toBe(true)
  })
})

describe('settings sync tenant context', () => {
  it('opens the worker transaction with exactly the target tenant and no admin bypass', async () => {
    const stopped = new Error('transaction boundary inspected')
    let observed: ReturnType<typeof getDatabaseTenantContext>
    const db = { transaction: () => ({ setIsolationLevel: () => ({ execute: async () => {
      observed = getDatabaseTenantContext()
      throw stopped
    } }) }) } as unknown as Kysely<Database>
    const tenantId = '11111111-1111-4111-8111-111111111111'
    await expect(runWithDatabaseTenantContext({ tenantRole: 'platform_worker', isPlatformAdmin: true },
      () => new SemanticMemorySettingsAdmissionSync(db).syncTenant(tenantId))).rejects.toBe(stopped)
    expect(observed!).toEqual({ tenantId, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: false })
  })
  it('rejects a different tenant in a user request before opening a transaction', async () => {
    const transaction = vi.fn()
    const db = { transaction } as unknown as Kysely<Database>
    await expect(runWithDatabaseTenantContext({ tenantId: '11111111-1111-4111-8111-111111111111',
      userId: '33333333-3333-4333-8333-333333333333', tenantRole: 'owner' },
      () => new SemanticMemorySettingsAdmissionSync(db).syncTenant('22222222-2222-4222-8222-222222222222')))
      .rejects.toThrow('SEMANTIC_MEMORY_SETTINGS_TENANT_CONTEXT_MISMATCH')
    expect(transaction).not.toHaveBeenCalled()
  })
})
