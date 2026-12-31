export const LEGACY_MIGRATION_RUNNER_ERROR =
  'The Core TypeScript migration runner is retired for Schema V1. Use pnpm db:migrate; individual up/down modules are archive-only.'

/**
 * Permanent fail-closed boundary for the former in-process module loader.
 *
 * Package-level migration aliases delegate to the fixed Flyway wrapper. Any
 * caller that still supplies a historical TypeScript filename or direction is
 * using the retired authority and must stop instead of mutating a V1 database.
 */
export const rejectLegacyMigrationInvocation = (arguments_: readonly string[]): never => {
  const suffix = arguments_.length > 0 ? ` Received ${arguments_.length} legacy argument(s).` : ''
  throw new Error(`${LEGACY_MIGRATION_RUNNER_ERROR}${suffix}`)
}

export const parseMigrationDirection = (_value: string | undefined): never =>
  rejectLegacyMigrationInvocation([])

export const resolveMigrationDescriptor = async (
  _migrationFile: string,
  _directionValue: string | undefined
): Promise<never> => rejectLegacyMigrationInvocation([_migrationFile])
