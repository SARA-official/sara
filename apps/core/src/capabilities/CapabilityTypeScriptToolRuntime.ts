import type { CapabilitySideEffectLevel, GeneratedArtifact, StaticAnalysisResult } from './types'
import type { SandboxExecutionResult } from './types'

const FORBIDDEN_TS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bprocess\.env\b/, reason: 'forbidden_secret_env_access' },
  {
    pattern: /\b(getDatabase|new\s+Kysely|pg\.Client|Pool)\b/,
    reason: 'forbidden_direct_db_access',
  },
  { pattern: /\bfetch\s*\(/, reason: 'forbidden_unreviewed_network_access' },
  { pattern: /\baxios\./, reason: 'forbidden_unreviewed_network_access' },
  { pattern: /\bwriteFile(Sync)?\s*\(/, reason: 'forbidden_filesystem_write' },
  { pattern: /\bunlink(Sync)?\s*\(/, reason: 'forbidden_filesystem_delete' },
  { pattern: /\bexec(Sync)?\s*\(/, reason: 'forbidden_shell_execution' },
  { pattern: /\bspawn(Sync)?\s*\(/, reason: 'forbidden_process_spawn' },
  { pattern: /\beval\s*\(/, reason: 'forbidden_dynamic_execution' },
  { pattern: /\bnew\s+Function\s*\(/, reason: 'forbidden_dynamic_execution' },
]

const MUTATING_SIDE_EFFECT_LEVELS = new Set<CapabilitySideEffectLevel>([
  'draft_only',
  'internal_write',
  'external_write',
  'external_send',
  'delete',
  'financial',
  'legal',
])

function hasRequiredExport(content: string, name: string): boolean {
  const exportRegex = new RegExp(`export\\s+(const|function)\\s+${name}\\b`)
  return exportRegex.test(content)
}

function supportsDryRun(content: string): boolean {
  return /\bdry_run\b/.test(content) && /\bCoreEngine\b|\bcoreEngine\b/.test(content)
}

function supportsIdempotency(content: string): boolean {
  return /\bidempotency_key\b|\bidempotencyKey\b/.test(content)
}

function usesZodSchema(content: string): boolean {
  return /\bfrom\s+['"]zod['"]/.test(content) && /\bz\.(object|record)\s*\(/.test(content)
}

export class CapabilityTypeScriptToolRuntime {
  analyzeTypeScript(input: {
    content: string
    sideEffectLevel: CapabilitySideEffectLevel
  }): StaticAnalysisResult {
    const issues: string[] = []
    const riskFlags: string[] = []
    const mutating = MUTATING_SIDE_EFFECT_LEVELS.has(input.sideEffectLevel)

    for (const rule of FORBIDDEN_TS_PATTERNS) {
      if (rule.pattern.test(input.content)) {
        issues.push(rule.reason)
      }
    }
    if (!usesZodSchema(input.content)) {
      issues.push('missing_zod_schema')
    }
    if (!hasRequiredExport(input.content, 'InputSchema')) {
      issues.push('missing_input_schema_export')
    }
    if (!hasRequiredExport(input.content, 'OutputSchema')) {
      issues.push('missing_output_schema_export')
    }
    if (!/\btool_key\b/.test(input.content)) {
      issues.push('missing_tool_metadata')
    }
    if (!/\bhandler\s*:/.test(input.content) && !hasRequiredExport(input.content, 'handler')) {
      issues.push('missing_handler')
    }
    if (!/\bToolDef\b/.test(input.content)) {
      issues.push('missing_tooldef_contract')
    }
    if (mutating && !supportsDryRun(input.content)) {
      issues.push('missing_coreengine_dry_run_support')
    }
    if (mutating && !supportsIdempotency(input.content)) {
      issues.push('missing_idempotency_support')
    }
    if (mutating) {
      riskFlags.push('side_effect_candidate_requires_phase8_review')
    }

    return {
      passed: issues.length === 0,
      issues,
      risk_flags: riskFlags,
      metadata: {
        analyzer: 'static_ts_core_tool_v1',
        mutating_side_effect_level: mutating,
        dry_run_supported: supportsDryRun(input.content),
        idempotency_supported: supportsIdempotency(input.content),
      },
    }
  }

  validateTypeScriptTool(input: {
    artifact: GeneratedArtifact
    staticAnalysis: StaticAnalysisResult
  }): SandboxExecutionResult {
    const started = performance.now()
    const hasArtifactShape =
      input.artifact.artifact_type === 'typescript_tool' &&
      input.artifact.runtime === 'ts_core_tool' &&
      input.artifact.language === 'typescript' &&
      input.artifact.entrypoint?.endsWith('.ts') === true

    const passed = input.staticAnalysis.passed && hasArtifactShape
    const issues = [
      ...input.staticAnalysis.issues,
      ...(hasArtifactShape ? [] : ['invalid_typescript_artifact_shape']),
    ]

    return {
      success: passed,
      output_json: {
        status: passed ? 'ok' : 'error',
        data: {
          artifact_type: input.artifact.artifact_type,
          runtime: input.artifact.runtime,
          language: input.artifact.language,
          entrypoint: input.artifact.entrypoint,
          static_analysis_passed: input.staticAnalysis.passed,
        },
        confidence: passed ? 0.8 : 0,
        warnings: issues,
        metadata: {
          runtime: 'ts_core_tool',
          validation: 'static_candidate_v1',
          executable_in_production: false,
        },
      },
      logs_ref: null,
      duration_ms: Math.round(performance.now() - started),
      error: passed ? null : issues.join(','),
      resource_usage: {
        runtime: 'ts_core_tool_static_candidate_v1',
      },
    }
  }
}

export const capabilityTypeScriptToolRuntime = new CapabilityTypeScriptToolRuntime()
