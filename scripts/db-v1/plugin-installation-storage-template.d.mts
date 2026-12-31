// Type declarations for plugin-installation-storage-template.mjs, so that Core's installation
// service (apps/core/src/plugins/installation/storage-installer.ts, PLAT-101 S3) runs the same
// reviewed catalog query and comparator as the canonical Schema V1 verifier instead of a copy.

export declare const TEMPLATE_SCHEMA: string
export declare const DIRECT_ADMINISTRATOR_ROLE: string
export declare const BROKER_ROLE: string
export declare const TENANT_CONTEXT_PREDICATE: string
export declare const DEPARSED_TENANT_CONTEXT_PREDICATE: string
export declare const RUNTIME_RELATION_PRIVILEGES: Readonly<{
  r: readonly string[]
  S: readonly string[]
}>
export declare const FACT_KEYS: readonly string[]

export declare function quoteIdentifier(value: string): string
export declare function quoteLiteral(value: string): string
export declare function expectedTenantCheckDefinition(tenantId: string): string

export declare function buildInstallationStorageProvisioningSql(input: {
  installationId: string
  tenantId: string
}): string
export declare function buildInstallationStorageVerificationSql(input: {
  installationId: string
}): string
export declare function buildInstallationStorageRollbackSql(input: {
  installationId: string
}): string

export interface InstallationStorageEvaluation {
  ok: boolean
  status: 'ok' | 'not_provisioned' | 'violation'
  populated: boolean
  violations: string[]
}

export declare function evaluateInstallationStorageFacts(
  facts: Record<string, unknown>,
  options: { installationId: string }
): InstallationStorageEvaluation
