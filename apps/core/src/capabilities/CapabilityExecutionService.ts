import { getDatabase } from '../config/database'
import type { Database } from '../config/database'
import type { Kysely } from 'kysely'
import { capabilityArtifactService } from './CapabilityArtifactService'
import {
  attachRealDataSourceToSandboxResult,
  capabilityDataSourceService,
  type CapabilityDataSourceService,
} from './CapabilityDataSourceService'
import { capabilitySandboxService } from './CapabilitySandboxService'
import { capabilityUsageService } from './CapabilityUsageService'
import type { SandboxExecutionResult, StaticAnalysisResult } from './types'
import { artifactRefBoundToRow } from './utils'

type ArtifactReader = Pick<typeof capabilityArtifactService, 'readArtifactContent'>
type PythonSandbox = Pick<typeof capabilitySandboxService, 'analyzePython' | 'runPython'>
type UsageRecorder = Pick<typeof capabilityUsageService, 'recordUsage'>
type DataSourceHydrator = Pick<CapabilityDataSourceService, 'hydrateInputForVersion'>

export class CapabilityExecutionError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly statusCode = 400
  ) {
    super(message)
    this.name = 'CapabilityExecutionError'
  }
}

export interface CapabilityExecutionResult {
  capability_id: string
  capability_version_id: string
  result: SandboxExecutionResult
  usage: Awaited<ReturnType<UsageRecorder['recordUsage']>>
}

function recordFromJson(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function numberFromPolicy(
  policy: Record<string, unknown>,
  key: 'timeout_ms' | 'max_output_bytes'
): number | undefined {
  const value = Number(policy[key])
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function failedResult(input: {
  error: string
  durationMs?: number
  resourceUsage?: Record<string, unknown>
}): SandboxExecutionResult {
  return {
    success: false,
    output_json: null,
    logs_ref: null,
    duration_ms: input.durationMs ?? 0,
    error: input.error,
    resource_usage: input.resourceUsage ?? {},
  }
}

export class CapabilityExecutionService {
  private db: Kysely<Database>
  private artifactService: ArtifactReader
  private sandboxService: PythonSandbox
  private usageService: UsageRecorder
  private dataSourceService: DataSourceHydrator

  constructor(deps?: {
    db?: Kysely<Database>
    artifactService?: ArtifactReader
    sandboxService?: PythonSandbox
    usageService?: UsageRecorder
    dataSourceService?: DataSourceHydrator
  }) {
    this.db = deps?.db ?? getDatabase()
    this.artifactService = deps?.artifactService ?? capabilityArtifactService
    this.sandboxService = deps?.sandboxService ?? capabilitySandboxService
    this.usageService = deps?.usageService ?? capabilityUsageService
    this.dataSourceService = deps?.dataSourceService ?? capabilityDataSourceService
  }

  async executePrivateReadonly(input: {
    tenantId: string
    userId: string
    capabilityId: string
    capabilityVersionId?: string | null
    inputPayload: Record<string, unknown>
  }): Promise<CapabilityExecutionResult> {
    if (!input.userId) {
      throw new CapabilityExecutionError(
        'EXECUTION_CALLER_REQUIRED',
        'Capability execution requires an authenticated caller',
        401
      )
    }

    const capability = await this.db
      .selectFrom('capabilities')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.capabilityId)
      .executeTakeFirst()

    if (!capability) {
      throw new CapabilityExecutionError('CAPABILITY_NOT_FOUND', 'Capability not found', 404)
    }
    if (capability.status !== 'active') {
      throw new CapabilityExecutionError(
        'CAPABILITY_NOT_ACTIVE',
        'Capability must be active before execution',
        409
      )
    }

    const versionId = input.capabilityVersionId ?? capability.current_version_id
    if (!versionId) {
      throw new CapabilityExecutionError(
        'CAPABILITY_VERSION_NOT_FOUND',
        'Capability has no current version',
        404
      )
    }

    const version = await this.db
      .selectFrom('capability_versions')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('capability_id', '=', capability.id)
      .where('id', '=', versionId)
      .executeTakeFirst()

    if (!version) {
      throw new CapabilityExecutionError(
        'CAPABILITY_VERSION_NOT_FOUND',
        'Capability version not found',
        404
      )
    }
    if (version.status !== 'private_active') {
      throw new CapabilityExecutionError(
        'VERSION_NOT_PRIVATE_ACTIVE',
        'Capability version must be private active before execution',
        409
      )
    }
    if (version.side_effect_level !== 'read_only') {
      throw new CapabilityExecutionError(
        'VERSION_NOT_READ_ONLY',
        'Only read-only capabilities can be executed by this endpoint',
        409
      )
    }
    if (version.autonomy_level !== 'analyze_only') {
      throw new CapabilityExecutionError(
        'VERSION_NOT_ANALYZE_ONLY',
        'Only analyze-only capabilities can be executed by this endpoint',
        409
      )
    }
    if (version.runtime_type !== 'python_sandbox') {
      throw new CapabilityExecutionError(
        'UNSUPPORTED_RUNTIME',
        'Only python_sandbox capabilities can be executed by this endpoint',
        409
      )
    }

    const artifact = await this.db
      .selectFrom('capability_artifacts')
      .select([
        'id',
        'tenant_id',
        'capability_id',
        'capability_version_id',
        'attempt_id',
        'entrypoint',
        'content_ref',
        'runtime',
        'created_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('capability_id', '=', capability.id)
      .where('capability_version_id', '=', version.id)
      .where('runtime', '=', 'python_sandbox')
      .orderBy('created_at', 'desc')
      .executeTakeFirst()

    if (!artifact) {
      throw new CapabilityExecutionError('ARTIFACT_NOT_FOUND', 'Executable artifact not found', 404)
    }
    // The stored ref must be exactly the ref this row's own tenant/capability/version/attempt
    // would produce. Checked here, before any read, so it holds whatever the ref parser accepts.
    if (!(await artifactRefBoundToRow(this.db, artifact))) {
      throw new CapabilityExecutionError(
        'ARTIFACT_REF_MISMATCH',
        'Executable artifact reference does not belong to this capability version',
        409
      )
    }

    const content = await this.artifactService.readArtifactContent(artifact.content_ref)
    if (!content) {
      throw new CapabilityExecutionError(
        'ARTIFACT_CONTENT_UNAVAILABLE',
        'Executable artifact content is unavailable',
        409
      )
    }

    const sandboxPolicy = recordFromJson(version.sandbox_policy)
    const staticAnalysis = this.sandboxService.analyzePython(content)
    if (!staticAnalysis.passed) {
      const result = failedResult({
        error: `static_analysis_failed:${staticAnalysis.issues.join(',')}`,
        resourceUsage: {
          analyzer: 'static_python_v1',
          issues: staticAnalysis.issues,
          risk_flags: staticAnalysis.risk_flags,
        },
      })
      const usage = await this.recordUsage({
        tenantId: input.tenantId,
        userId: input.userId,
        capabilityId: capability.id,
        capabilityVersionId: version.id,
        inputPayload: input.inputPayload,
        result,
      })
      return {
        capability_id: capability.id,
        capability_version_id: version.id,
        result,
        usage,
      }
    }

    // Email hydration is scoped to the caller's own mailbox rows (email_message.user_id), never
    // tenant-wide: the hydrated payload is handed to the sandbox and recorded in the usage row.
    const hydrated = await this.dataSourceService.hydrateInputForVersion({
      tenantId: input.tenantId,
      userId: input.userId,
      version,
      inputPayload: input.inputPayload,
      fallbackLimit: 1000,
    })
    if (hydrated.hydrated && hydrated.provenance?.source_row_count === 0) {
      const result = failedResult({
        error: 'real_email_rows_unavailable',
        resourceUsage: {
          real_data_source: hydrated.provenance,
        },
      })
      const usage = await this.recordUsage({
        tenantId: input.tenantId,
        userId: input.userId,
        capabilityId: capability.id,
        capabilityVersionId: version.id,
        inputPayload: hydrated.inputPayload,
        result,
        staticAnalysis,
      })
      return {
        capability_id: capability.id,
        capability_version_id: version.id,
        result,
        usage,
      }
    }

    const result = attachRealDataSourceToSandboxResult(
      await this.sandboxService.runPython({
        content,
        inputJson: hydrated.inputPayload,
        timeoutMs: numberFromPolicy(sandboxPolicy, 'timeout_ms'),
        maxOutputBytes: numberFromPolicy(sandboxPolicy, 'max_output_bytes'),
      }),
      hydrated.provenance
    )
    const usage = await this.recordUsage({
      tenantId: input.tenantId,
      userId: input.userId,
      capabilityId: capability.id,
      capabilityVersionId: version.id,
      inputPayload: hydrated.inputPayload,
      result,
      staticAnalysis,
    })

    return {
      capability_id: capability.id,
      capability_version_id: version.id,
      result,
      usage,
    }
  }

  private async recordUsage(input: {
    tenantId: string
    userId: string
    capabilityId: string
    capabilityVersionId: string
    inputPayload: Record<string, unknown>
    result: SandboxExecutionResult
    staticAnalysis?: StaticAnalysisResult
  }) {
    return this.usageService.recordUsage({
      tenantId: input.tenantId,
      capabilityId: input.capabilityId,
      capabilityVersionId: input.capabilityVersionId,
      userId: input.userId,
      inputPayload: input.inputPayload,
      outputPayload: input.result.output_json ?? undefined,
      success: input.result.success,
      error: input.result.error,
      latencyMs: input.result.duration_ms,
      userFeedback: input.staticAnalysis
        ? {
            static_analysis_passed: input.staticAnalysis.passed,
            static_analysis_issues: input.staticAnalysis.issues,
          }
        : null,
    })
  }
}

export const capabilityExecutionService = new CapabilityExecutionService()
