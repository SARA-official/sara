import { afterEach, describe, expect, it, vi } from 'vitest'

const notify = vi.fn(async (_input: any) => 1)
let attempt: Record<string, unknown>
vi.mock('./NotificationService', () => ({ notificationService: { notifyProviderKeyIssue: (input: any) => notify(input) } }))
vi.mock('../config/database', () => ({ getDatabase: () => {
  const query: Record<string, unknown> = {}
  Object.assign(query, { innerJoin: () => query, select: () => query, where: () => query, orderBy: () => query,
    limit: () => query, executeTakeFirst: async () => attempt })
  return { selectFrom: () => query }
} }))

import { providerCredentialIssueDedupeKey } from '../ai-runtime/usage/providerKeyIssue'
import { notifyGivenUpOwnServerStep } from './ProviderKeyIssueNotifier'

const input = { tenantId: '00000000-0000-4000-8000-000000000001', actorUserId: '00000000-0000-4000-8000-000000000002',
  runId: '00000000-0000-4000-8000-000000000003', workload: 'chat.memory_pass' as const }
const timedOut = { resolved_model: 'qwen3:0.6b', credential_id: '00000000-0000-4000-8000-000000000004',
  terminal_status: 'timed_out', auth_mode: 'none', provider_type: 'openai' }

describe('a given-up step on the own model server', () => {
  afterEach(() => { vi.unstubAllEnvs(); notify.mockClear() })

  it('is reported at once, under a key the bell does not hold back', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    attempt = timedOut
    await notifyGivenUpOwnServerStep(input)
    const sent = notify.mock.calls[0]![0]
    expect(providerCredentialIssueDedupeKey(sent.metadata.provider, sent.credentialId, sent.metadata.reason)).not.toBeNull()
    expect(sent.text({ language: 'en', timeZone: 'Europe/Vienna' }).body).toContain('qwen3:0.6b')
  })

  it('says nothing for a hosted key or a model that answered', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    for (attempt of [{ ...timedOut, auth_mode: 'api_key' }, { ...timedOut, terminal_status: 'succeeded' }]) {
      await notifyGivenUpOwnServerStep(input)
    }
    expect(notify).not.toHaveBeenCalled()
  })
})
