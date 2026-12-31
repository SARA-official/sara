import { afterAll, expect, test, vi } from 'vitest'

const { previousCoreEngineEnabled } = vi.hoisted(() => {
  const previousCoreEngineEnabled = process.env.CORE_ENGINE_ENABLED
  process.env.CORE_ENGINE_ENABLED = 'false'
  return { previousCoreEngineEnabled }
})

import { CoreEngine } from './coreEngine'

afterAll(() => {
  if (previousCoreEngineEnabled === undefined) {
    delete process.env.CORE_ENGINE_ENABLED
  } else {
    process.env.CORE_ENGINE_ENABLED = previousCoreEngineEnabled
  }
  vi.resetModules()
})

test('CoreEngine rejects execution when CORE_ENGINE_ENABLED=false', async () => {
  const engine = new CoreEngine()

  await expect(
    engine.execute({
      source: 'chat',
      lane: 'chat',
      tenant_id: '00000000-0000-4000-8000-000000000001',
      principal_type: 'human',
      principal_id: '11111111-1111-4111-8111-111111111111',
      raw_intent: {
        intent: 'tasks.search',
        payload: {
          limit: 1,
        },
      },
      idempotency_key: 'feature-flag-test',
    })
  ).rejects.toMatchObject({
    code: 'FEATURE_DISABLED',
    statusCode: 503,
  })
})
