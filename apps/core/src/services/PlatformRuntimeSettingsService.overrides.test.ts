import { describe, expect, it, vi } from 'vitest'
import {
  buildWorkerRuntimeSettingsState,
  normalizeWorkerRuntimePatch,
} from './PlatformRuntimeSettingsService'

/**
 * Regression net for the 2026-08-13 worker crash-loop: a stored `worker_runtime` override
 * row containing one unrecognized key made `normalizeStoredOverrides` throw on every worker
 * boot — including the deploy system's rollback boots (activation exit 70, rollback exit 71,
 * 631 restarts). A bad settings row must degrade loudly, never brick the boot.
 */

function stateFor(overrides: Record<string, unknown>) {
  return buildWorkerRuntimeSettingsState({
    overrides: overrides as never,
    envSource: {} as NodeJS.ProcessEnv,
  })
}

it('exposes the request SQL threshold through the existing runtime settings path', () => {
  expect(stateFor({}).effective_settings.DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD).toBe(60)
  const state = buildWorkerRuntimeSettingsState({
    overrides: normalizeWorkerRuntimePatch({ DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD: 25 }),
    envSource: { DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD: '40' } as NodeJS.ProcessEnv,
  })
  expect(state.effective_env.DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD).toBe('25')
  expect(state.fields.find(field => field.key === 'DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD'))
    .toMatchObject({ restart_target: 'core', effective_value: 25 })
  expect(() => normalizeWorkerRuntimePatch({ DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD: -1 })).toThrow()
})

it('defaults IMAP polling to 60 seconds and preserves a stored override', () => {
  const defaults = stateFor({})
  expect(defaults.effective_settings.HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS).toBe(60)
  expect(defaults.fields.find(field => field.key === 'HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS'))
    .toMatchObject({ effective_value: 60, source: 'default' })

  const overridden = stateFor({ HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS: 120 })
  expect(overridden.effective_settings.HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS).toBe(120)
  expect(overridden.fields.find(field => field.key === 'HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS'))
    .toMatchObject({ effective_value: 120, source: 'override' })
})

describe('stored worker_runtime override fail-safe', () => {
  it('boots through an unrecognized key, keeps every valid override, and logs the drop', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const state = stateFor({
        TOTALLY_UNKNOWN_KEY: true,
        HEARTBEAT_ENABLED: false,
        HEARTBEAT_BATCH_ENRICH: 5,
      })
      expect(state.effective_settings.HEARTBEAT_ENABLED).toBe(false)
      expect(state.effective_settings.HEARTBEAT_BATCH_ENRICH).toBe(5)
      expect(state.settings).not.toHaveProperty('TOTALLY_UNKNOWN_KEY')
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('salvaged'),
        expect.objectContaining({
          dropped: [{ key: 'TOTALLY_UNKNOWN_KEY', reason: 'unrecognized key' }],
        })
      )
    } finally {
      consoleError.mockRestore()
    }
  })

  it('drops only the entry with an invalid value, not the whole row', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const state = stateFor({
        HEARTBEAT_BATCH_ENRICH: 'not-a-number',
        MEMORY_FIREWALL_ENABLED: true,
      })
      expect(state.effective_settings.MEMORY_FIREWALL_ENABLED).toBe(true)
      // The invalid entry falls back to the default instead of poisoning the boot.
      expect(state.settings).not.toHaveProperty('HEARTBEAT_BATCH_ENRICH')
    } finally {
      consoleError.mockRestore()
    }
  })

  it('a fully valid override row is passed through without any error logging', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const state = stateFor({ HEARTBEAT_ENABLED: true })
      expect(state.effective_settings.HEARTBEAT_ENABLED).toBe(true)
      expect(consoleError).not.toHaveBeenCalled()
    } finally {
      consoleError.mockRestore()
    }
  })
})

describe('EMAIL_TRIAGE_AI_STEP_ENABLED as a supported override', () => {
  it('is accepted as a stored override and reflected in the effective settings', () => {
    const state = stateFor({ EMAIL_TRIAGE_AI_STEP_ENABLED: false })
    const field = state.effective_settings
    expect(field.EMAIL_TRIAGE_AI_STEP_ENABLED).toBe(false)
    const definition = state.effective_env
    expect(definition.EMAIL_TRIAGE_AI_STEP_ENABLED).toBe('false')
  })

  it('override wins over env, env wins over the false default', () => {
    const envOnly = buildWorkerRuntimeSettingsState({
      envSource: { EMAIL_TRIAGE_AI_STEP_ENABLED: 'true' } as unknown as NodeJS.ProcessEnv,
    })
    expect(envOnly.effective_settings.EMAIL_TRIAGE_AI_STEP_ENABLED).toBe(true)

    const overridden = buildWorkerRuntimeSettingsState({
      overrides: { EMAIL_TRIAGE_AI_STEP_ENABLED: false } as never,
      envSource: { EMAIL_TRIAGE_AI_STEP_ENABLED: 'true' } as unknown as NodeJS.ProcessEnv,
    })
    expect(overridden.effective_settings.EMAIL_TRIAGE_AI_STEP_ENABLED).toBe(false)

    const defaulted = buildWorkerRuntimeSettingsState({ envSource: {} as NodeJS.ProcessEnv })
    expect(defaulted.effective_settings.EMAIL_TRIAGE_AI_STEP_ENABLED).toBe(false)
  })

  it('is patchable through the admin patch schema', () => {
    expect(normalizeWorkerRuntimePatch({ EMAIL_TRIAGE_AI_STEP_ENABLED: true })).toEqual({
      EMAIL_TRIAGE_AI_STEP_ENABLED: true,
    })
    expect(normalizeWorkerRuntimePatch({ EMAIL_TRIAGE_AI_STEP_ENABLED: null })).toEqual({
      EMAIL_TRIAGE_AI_STEP_ENABLED: null,
    })
  })
})

describe('Demo worker runtime provenance', () => {
  it('preserves the exact demo environment, role, and release channel', () => {
    const state = buildWorkerRuntimeSettingsState({
      envSource: {} as NodeJS.ProcessEnv,
      workerRuntime: {
        process_name: 'sara-core-worker-demo',
        status: 'online',
        started_at: '2026-08-24T00:00:00.000Z',
        last_seen_at: '2026-08-24T00:00:10.000Z',
        heartbeat_enabled: false,
        queues: ['queue.demo.ai_employee.run'],
        config: {
          runtime_environment: 'demo',
          worker_process_role: 'demo',
          worker_release_channel: 'demo',
          worker_compatibility_mode: 'disabled',
          build_commit: 'a'.repeat(40),
        },
      },
    })

    expect(state.runtime.worker).toMatchObject({
      process_name: 'sara-core-worker-demo',
      runtime_environment: 'demo',
      worker_process_role: 'demo',
      worker_release_channel: 'demo',
      worker_compatibility_mode: 'disabled',
      release_sha: 'a'.repeat(40),
      queues: ['queue.demo.ai_employee.run'],
    })
  })
})


it('exposes the effective research inactivity setting through the existing runtime registry', () => {
  const defaults = stateFor({})
  expect(defaults.effective_settings.WORKPLANNER_NODE_STALL_TIMEOUT_MS).toBe(300_000)
  const state = stateFor({ WORKPLANNER_NODE_STALL_TIMEOUT_MS: 900_000 })
  expect(state.effective_env.WORKPLANNER_NODE_STALL_TIMEOUT_MS).toBe('900000')
  expect(state.fields.find((field) => field.key === 'WORKPLANNER_NODE_STALL_TIMEOUT_MS')).toMatchObject({
    effective_value: 900_000, source: 'override', min: 60_000, max: 21_600_000,
  })
  expect(() => normalizeWorkerRuntimePatch({ WORKPLANNER_NODE_STALL_TIMEOUT_MS: 59_999 })).toThrow()
})


it('accepts contacts.waiting_assessor alongside the recorded worker lanes and retains enum validation', () => {
  const lanes = [
    'artifact.render', 'ai_employee.runtime_reentry', 'connector.fetch', 'asset.extract',
    'memory.firewall', 'prepared.advance', 'email.spam_scan', 'email.gate', 'feed.materialize',
    'email.enrich', 'integration.sync_run_reaper', 'work_capture.purge', 'object.enrich',
    'outbound.send_drain', 'lagebild.refresh', 'ai_budget.reservation_expiry', 'automation.schedule_dispatch',
    'contacts.waiting_assessor',
  ]
  const patch = normalizeWorkerRuntimePatch({ HEARTBEAT_ENABLED_LANES: lanes })
  expect(patch.HEARTBEAT_ENABLED_LANES).toEqual(lanes)
  const state = stateFor(patch)
  expect(state.effective_settings.HEARTBEAT_ENABLED_LANES).toEqual(lanes)
  expect(state.fields.find(field => field.key === 'HEARTBEAT_ENABLED_LANES')?.options)
    .toContain('contacts.waiting_assessor')
  expect(() => normalizeWorkerRuntimePatch({ HEARTBEAT_ENABLED_LANES: [...lanes, 'contacts.unknown_lane'] })).toThrow()
})
