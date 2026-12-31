export const runtimeEnvironmentValues = ['production', 'dev', 'demo'] as const

export type RuntimeEnvironment = (typeof runtimeEnvironmentValues)[number]
export type WorkerReleaseChannel = 'main' | 'dev' | 'demo'

export interface RootManagedRuntimeEnvironment {
  runtimeEnvironment: RuntimeEnvironment
  workerReleaseChannel: WorkerReleaseChannel | null
  workerProcessName: string | null
  legacyGlobalCompatibilityEnabled: boolean
  productionWorkerCutoverEnabled: boolean
}

const capturedRootProcessEnvironment = Object.freeze({
  SARA_RUNTIME_ENVIRONMENT: process.env.SARA_RUNTIME_ENVIRONMENT,
  SARA_WORKER_RELEASE_CHANNEL: process.env.SARA_WORKER_RELEASE_CHANNEL,
  SARA_PROCESS_NAME: process.env.SARA_PROCESS_NAME,
  SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED:
    process.env.SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED,
  SARA_PRODUCTION_WORKER_CUTOVER_ENABLED: process.env.SARA_PRODUCTION_WORKER_CUTOVER_ENABLED,
})

/**
 * Returns only the deployment identity fields captured before dotenv was loaded. Consumers that
 * must fail closed on malformed identities can inspect the raw captured values without falling
 * back to mutable process.env or an env file.
 */
export function getCapturedRootManagedRuntimeIdentity(): Readonly<{
  runtimeEnvironment: string | undefined
  processName: string | undefined
}> {
  return Object.freeze({
    runtimeEnvironment: capturedRootProcessEnvironment.SARA_RUNTIME_ENVIRONMENT,
    processName: capturedRootProcessEnvironment.SARA_PROCESS_NAME,
  })
}

function requiredValue(name: string, value: string | undefined): string {
  const normalized = value?.trim()
  if (!normalized) {
    throw new Error(`${name} must be explicitly set by the root-managed process environment.`)
  }
  return normalized
}

export function parseRuntimeEnvironment(value: string | undefined): RuntimeEnvironment {
  const normalized = requiredValue('SARA_RUNTIME_ENVIRONMENT', value)
  if (normalized !== 'production' && normalized !== 'dev' && normalized !== 'demo') {
    throw new Error('SARA_RUNTIME_ENVIRONMENT must be exactly "production", "dev", or "demo".')
  }
  return normalized
}

export function parseWorkerReleaseChannel(value: string | undefined): WorkerReleaseChannel | null {
  const normalized = value?.trim()
  if (!normalized) return null
  if (normalized !== 'main' && normalized !== 'dev' && normalized !== 'demo') {
    throw new Error('SARA_WORKER_RELEASE_CHANNEL must be exactly "main", "dev", or "demo".')
  }
  return normalized
}

export function parseExplicitRootBoolean(name: string, value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return false
  if (normalized === 'true') return true
  if (normalized === 'false') return false
  throw new Error(`${name} must be exactly "true" or "false" when set.`)
}

export function resolveRootManagedRuntimeEnvironment(
  source: Readonly<Record<string, string | undefined>> = capturedRootProcessEnvironment
): RootManagedRuntimeEnvironment {
  return {
    runtimeEnvironment: parseRuntimeEnvironment(source.SARA_RUNTIME_ENVIRONMENT),
    workerReleaseChannel: parseWorkerReleaseChannel(source.SARA_WORKER_RELEASE_CHANNEL),
    workerProcessName: source.SARA_PROCESS_NAME?.trim() || null,
    legacyGlobalCompatibilityEnabled: parseExplicitRootBoolean(
      'SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED',
      source.SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED
    ),
    productionWorkerCutoverEnabled: parseExplicitRootBoolean(
      'SARA_PRODUCTION_WORKER_CUTOVER_ENABLED',
      source.SARA_PRODUCTION_WORKER_CUTOVER_ENABLED
    ),
  }
}

export function getCapturedRuntimeEnvironment(): RuntimeEnvironment {
  return parseRuntimeEnvironment(capturedRootProcessEnvironment.SARA_RUNTIME_ENVIRONMENT)
}

export function getCapturedRuntimeEnvironmentIfPresent(): RuntimeEnvironment | undefined {
  if (!capturedRootProcessEnvironment.SARA_RUNTIME_ENVIRONMENT?.trim()) return undefined
  return parseRuntimeEnvironment(capturedRootProcessEnvironment.SARA_RUNTIME_ENVIRONMENT)
}

export function getCapturedProductionWorkerCutoverEnabled(): boolean {
  return parseExplicitRootBoolean(
    'SARA_PRODUCTION_WORKER_CUTOVER_ENABLED',
    capturedRootProcessEnvironment.SARA_PRODUCTION_WORKER_CUTOVER_ENABLED
  )
}

export function getCapturedLegacyGlobalCompatibilityEnabled(): boolean {
  return parseExplicitRootBoolean(
    'SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED',
    capturedRootProcessEnvironment.SARA_WORKER_LEGACY_GLOBAL_COMPATIBILITY_ENABLED
  )
}
