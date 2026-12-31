export interface PluginInstallationNames {
  readonly schemaName: string
  readonly roleName: string
  readonly ownerRoleName: string
}

export function derivePluginInstallationNames(installationId: string): PluginInstallationNames
