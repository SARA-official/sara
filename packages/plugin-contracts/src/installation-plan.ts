import type { PluginMigration } from './manifest'

/**
 * What installing a plugin release into one installation would do to that installation's schema.
 *
 * The decision is separated from the application on purpose. Applying a migration needs Core's
 * installation service and a transaction (PLAT-101); deciding *whether* there is anything to apply
 * needs only the manifest's declarations and the installation's own record of what it has already
 * run. Keeping the decision pure is what makes fresh, upgrade and no-op testable at all today —
 * and it is the half that must be right, because an installer that mistakes an upgrade for a no-op
 * silently leaves an installation on an old schema.
 */
export type InstallationPlanKind = 'fresh' | 'upgrade' | 'no_op'

/** One migration an installation has already run, as that installation recorded it. */
export interface AppliedMigration {
  readonly key: string
  readonly sha256: string
}

export interface InstallationPlan {
  readonly kind: InstallationPlanKind
  /** Declared migrations still to run, in declaration order. */
  readonly pending: readonly PluginMigration[]
  /** Keys already applied, in declaration order. */
  readonly satisfied: readonly string[]
}

export class InstallationPlanError extends Error {
  readonly name = 'InstallationPlanError'
}

/**
 * Derives the plan for one installation.
 *
 * Three situations are refused rather than planned, because each means the installation's history and
 * the manifest disagree about what has already run, and continuing would apply statements on top of
 * an unknown schema:
 *
 * - **A declared migration was applied with a different digest.** The file changed after it ran.
 *   An "upgrade" here would skip it (the key is present) while the database holds the statements
 *   from the old content — the most expensive kind of silent divergence, because everything keeps
 *   working until the first query that depends on the difference.
 * - **An applied migration is not declared.** The installation ran something this manifest does not
 *   know about: an older manifest that dropped a migration, or another plugin's state under this
 *   installation. Either way the manifest is not a description of this installation.
 *
 * - **A declared migration sits before one that already ran but has not run itself.** Applied
 *   migrations must be exactly the first N declared (prefix order); a migration inserted mid-list
 *   would run after its successor, against a schema its author never saw.
 *
 * No-op is only reported when every declared migration is present **and** its digest matches, so a
 * no-op is a statement about content, not about counting.
 */
export const planInstallation = (
  declared: readonly PluginMigration[],
  applied: readonly AppliedMigration[]
): InstallationPlan => {
  const declaredByKey = new Map(declared.map((migration) => [migration.key, migration]))
  if (declaredByKey.size !== declared.length) {
    throw new InstallationPlanError('Declared migrations contain a duplicate key.')
  }
  const appliedByKey = new Map(applied.map((migration) => [migration.key, migration]))
  if (appliedByKey.size !== applied.length) {
    throw new InstallationPlanError('Applied migrations contain a duplicate key.')
  }

  for (const [key] of appliedByKey) {
    if (!declaredByKey.has(key)) {
      throw new InstallationPlanError(
        `Installation applied migration "${key}", which this manifest does not declare.`
      )
    }
  }

  const pending: PluginMigration[] = []
  const satisfied: string[] = []
  for (const migration of declared) {
    const previous = appliedByKey.get(migration.key)
    if (previous === undefined) {
      pending.push(migration)
      continue
    }
    if (previous.sha256 !== migration.sha256) {
      throw new InstallationPlanError(
        `Migration "${migration.key}" was applied with digest ${previous.sha256} but is declared as ${migration.sha256}.`
      )
    }
    satisfied.push(migration.key)
  }

  // Prefix order: the applied migrations must be exactly the first N declared ones. A declared
  // migration inserted before one that already ran (a mid-list insertion) would otherwise be applied
  // AFTER its successor, on a schema its author never saw; that history is refused, not planned.
  for (const [index, key] of satisfied.entries()) {
    const expected = declared[index]?.key
    if (key !== expected) {
      throw new InstallationPlanError(
        `Migration "${expected}" is declared before the applied migration "${key}" but has not run; ` +
          'applied migrations must be a prefix of the declared order.'
      )
    }
  }

  const kind: InstallationPlanKind =
    applied.length === 0 ? 'fresh' : pending.length === 0 ? 'no_op' : 'upgrade'
  return { kind, pending, satisfied }
}

/**
 * A handle to one installation's storage.
 *
 * The installation id is bound when the scope is opened and is never a parameter afterwards, so a
 * caller holding installation A's scope has no way to *express* a read of installation B — the
 * isolation is a property of the type, not a rule a query is trusted to remember. `requireInScope`
 * is the boundary for rows that arrive from outside (a query result, a payload): it refuses a row
 * belonging to another installation instead of returning it.
 */
export interface InstallationScope {
  readonly installationId: string
  readonly scopeKey: string
}

export interface ScopedRow {
  readonly installation_id: string
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export const openInstallationScope = (installationId: string): InstallationScope => {
  if (!UUID_PATTERN.test(installationId)) {
    throw new InstallationPlanError('Installation scope requires a lowercase UUID installation id.')
  }
  return Object.freeze({
    installationId,
    scopeKey: `installation:${installationId}`,
  })
}

export const requireInScope = <TRow extends ScopedRow>(
  scope: InstallationScope,
  row: TRow
): TRow => {
  if (row.installation_id !== scope.installationId) {
    throw new InstallationPlanError(
      `Row belongs to installation ${row.installation_id}, not to ${scope.installationId}.`
    )
  }
  return row
}
