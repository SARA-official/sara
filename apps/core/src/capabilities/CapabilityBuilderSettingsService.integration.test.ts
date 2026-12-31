import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import {
  CapabilityBuilderSettingsService,
  type CapabilityBuilderConfig,
} from './CapabilityBuilderSettingsService'

const tenantId = id()
const userId = id()

let db: Kysely<Database>
let service: CapabilityBuilderSettingsService

async function cleanupRows() {
  await db.deleteFrom('capability_builder_settings').where('tenant_id', '=', tenantId).execute()
}

function configWithLoop(input?: {
  maxAttempts?: number
  sleepMs?: number
}): CapabilityBuilderConfig {
  return {
    version: '2026-05-14.v1',
    steps: [
      {
        id: 'extract-step',
        enabled: true,
        role: 'extract',
        title: 'Extract',
        objective: 'Build and qualify an extractor.',
        loops: [
          {
            id: 'quality-loop',
            label: 'Quality loop',
            max_attempts: input?.maxAttempts ?? 12,
            sleep_ms: input?.sleepMs ?? 250,
            fields: [],
            quality_gates: ['real_data_evidence_passed'],
            required_evidence: ['capability_tests'],
            prompts: [
              {
                id: 'repair',
                label: 'Repair',
                system_template: 'Repair failing capability attempts.',
                user_template: 'Issues: {{issues}}',
                variables: ['issues'],
                output_schema_json: { type: 'object' },
              },
            ],
          },
        ],
      },
    ],
  }
}

describe('CapabilityBuilderSettingsService', () => {
  beforeAll(async () => {
    db = createTestDb()
    service = new CapabilityBuilderSettingsService(db)
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupRows()
  })

  afterAll(async () => {
    await cleanupRows()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('creates an explicit loadable default without activating it', async () => {
    const state = await service.getState(tenantId, userId)

    expect(state.empty_config.steps).toHaveLength(0)
    expect(state.default_setting?.name).toBe('SARA Quality Default')
    expect(state.default_setting?.status).toBe('draft')
    expect(state.default_setting?.config_json.steps.length).toBeGreaterThan(0)
    expect(state.active_setting).toBeNull()
  })

  it('saves, loads, and activates a tenant-wide builder profile', async () => {
    const draft = await service.createDraft({
      tenantId,
      userId,
      name: 'Quality Profile',
      description: 'Tenant quality profile',
      config: configWithLoop({ maxAttempts: 12, sleepMs: 500 }),
    })

    expect(draft.status).toBe('draft')
    expect(draft.config_hash).toHaveLength(64)

    const loaded = await service.getSetting(tenantId, draft.id)
    expect(loaded?.name).toBe('Quality Profile')

    const active = await service.activate({ tenantId, userId, settingId: draft.id })
    expect(active.status).toBe('active')

    const controls = service.controlsFor({
      setting: active,
      role: 'extract',
      sideEffectLevel: 'read_only',
      baselineMaxAttempts: 8,
    })
    expect(controls).toMatchObject({
      maxAttempts: 12,
      sleepMs: 500,
      matched_step_id: 'extract-step',
      matched_loop_id: 'quality-loop',
    })
  })

  it('does not allow profiles to lower the built-in attempt baseline', async () => {
    const draft = await service.createDraft({
      tenantId,
      userId,
      name: 'Too Low',
      config: configWithLoop({ maxAttempts: 1, sleepMs: 0 }),
    })
    const active = await service.activate({ tenantId, userId, settingId: draft.id })

    const controls = service.controlsFor({
      setting: active,
      role: 'extract',
      sideEffectLevel: 'read_only',
      baselineMaxAttempts: 8,
    })

    expect(controls.maxAttempts).toBe(8)
  })

  it('requires Save As for built-in default edits', async () => {
    const state = await service.getState(tenantId, userId)
    await expect(
      service.updateDraft({
        tenantId,
        settingId: state.default_setting?.id ?? '',
        name: 'Edited default',
        config: configWithLoop(),
      })
    ).rejects.toThrow(/built-in defaults cannot be edited/i)
  })
})
