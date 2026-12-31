import { createHash } from 'node:crypto'

const INSTALLATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const DOMAIN_SEPARATOR = 'sara.plugin.installation.v1:'
const SUFFIX_LENGTH = 20

/**
 * Derives the deterministic database identifiers reserved for one plugin installation.
 *
 * All three names share one 20-hex suffix: the installation schema (`plugin_i_`), the runtime
 * DML role (`plugin_r_`), and the DDL owner role (`plugin_o_`, template v2). The owner role is not
 * stored in the control plane; it is always re-derived from the same suffix, so a verifier can
 * prove the binding from `storage_role` alone.
 *
 * This function only derives names. It does not check whether any name is occupied, create
 * database objects, or authorize a migration.
 *
 * @param {string} installationId A canonical lowercase UUID.
 * @returns {{schemaName: string, roleName: string, ownerRoleName: string}}
 */
export function derivePluginInstallationNames(installationId) {
  if (typeof installationId !== 'string' || !INSTALLATION_ID_PATTERN.test(installationId)) {
    throw new TypeError('Plugin installation names require a canonical lowercase UUID.')
  }

  const suffix = createHash('sha256')
    .update(`${DOMAIN_SEPARATOR}${installationId}`, 'utf8')
    .digest('hex')
    .slice(0, SUFFIX_LENGTH)

  return Object.freeze({
    schemaName: `plugin_i_${suffix}`,
    roleName: `plugin_r_${suffix}`,
    ownerRoleName: `plugin_o_${suffix}`,
  })
}
