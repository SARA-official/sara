/**
 * Environment Configuration
 *
 * Validates and provides type-safe access to environment variables.
 *
 * The schema, the validation and the loader live in `./env-loader`; this module is the eager
 * value every consumer already imports. Splitting them is what lets a caller that must NOT
 * trigger validation at import time - `database-runtime.ts` - reach `loadEnv()` without pulling
 * the `env` below. Behaviour here is unchanged: importing this module validates, and an invalid
 * environment still exits.
 */

import { loadEnv } from './env-loader'

export {
  heartbeatLaneGateValues,
  loadEnv,
  preparedAdvanceWorkLaneGateValues,
  workerQueueGateValues,
} from './env-loader'
export type {
  HeartbeatLaneGateValue,
  PreparedAdvanceWorkLaneGateValue,
  ValidatedEnvironment,
  WorkerQueueGateValue,
} from './env-loader'

/**
 * Export validated environment variables
 * This is the single source of truth for all environment configuration
 */
export const env = loadEnv()

/**
 * Helper to check if we're in development mode
 */
export function isDevelopment(): boolean {
  return env.NODE_ENV === 'development'
}

/**
 * Helper to check if we're in production mode
 */
export function isProduction(): boolean {
  return env.NODE_ENV === 'production'
}

/**
 * Helper to check if we're in test mode
 */
export function isTest(): boolean {
  return env.NODE_ENV === 'test'
}
