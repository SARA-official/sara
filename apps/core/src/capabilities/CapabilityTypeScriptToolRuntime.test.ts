import { describe, expect, it } from 'vitest'
import { CapabilityTypeScriptToolRuntime } from './CapabilityTypeScriptToolRuntime'
import type { GeneratedArtifact } from './types'

const validReadOnlyTool = `
import { z } from 'zod'
import type { ToolDef } from '../types'

export const InputSchema = z.object({ query: z.string().min(1) }).strict()
export const OutputSchema = z.object({
  status: z.literal('ok'),
  data: z.record(z.string(), z.unknown()),
  confidence: z.number(),
  warnings: z.array(z.string()),
  metadata: z.record(z.string(), z.unknown()),
}).strict()

export const capabilityTool: ToolDef<typeof InputSchema> = {
  tool_key: 'capability_test_readonly',
  display_name: 'Capability Test Readonly',
  description: 'Validated read-only candidate.',
  category: 'capability',
  tier: 'tier2',
  risk: 'read_only',
  intent_family: 'capability.test',
  keywords: ['capability test'],
  negative_keywords: ['delete'],
  schema: InputSchema,
  handler: async () => OutputSchema.parse({
    status: 'ok',
    data: {},
    confidence: 0.8,
    warnings: [],
    metadata: { runtime: 'ts_core_tool' },
  }),
}
`

const validMutatingDryRunTool = `
import { z } from 'zod'
import type { ToolDef } from '../types'
import type { CoreEngineResult } from '../../coreengine'

export const InputSchema = z.object({
  dry_run: z.boolean().default(true),
  idempotency_key: z.string().min(1),
}).strict()
export const OutputSchema = z.object({
  status: z.string(),
  data: z.record(z.string(), z.unknown()),
  confidence: z.number(),
  warnings: z.array(z.string()),
  metadata: z.record(z.string(), z.unknown()),
}).strict()

async function previewWithCoreEngine(): Promise<CoreEngineResult | null> {
  return null
}

export const capabilityTool: ToolDef<typeof InputSchema> = {
  tool_key: 'capability_test_mutating_preview',
  display_name: 'Capability Test Mutating Preview',
  description: 'Validated dry-run candidate.',
  category: 'capability',
  tier: 'tier2',
  risk: 'mutation',
  intent_family: 'capability.test',
  keywords: ['capability test'],
  negative_keywords: ['delete'],
  schema: InputSchema,
  handler: async (_ctx, args) => {
    const preview = args.dry_run ? await previewWithCoreEngine() : null
    return OutputSchema.parse({
      status: preview ? 'dry_run_preview' : 'blocked',
      data: { idempotency_key: args.idempotency_key },
      confidence: 0.7,
      warnings: [],
      metadata: { CoreEngine: true },
    })
  },
}
`

function artifact(content: string): GeneratedArtifact {
  return {
    artifact_type: 'typescript_tool',
    language: 'typescript',
    runtime: 'ts_core_tool',
    content,
    entrypoint: 'tool.ts',
    dependencies: [],
    input_schema: { type: 'object' },
    output_schema: { type: 'object' },
    permissions_requested: [],
  }
}

describe('CapabilityTypeScriptToolRuntime', () => {
  it('accepts a read-only TypeScript tool candidate shape', () => {
    const runtime = new CapabilityTypeScriptToolRuntime()

    const analysis = runtime.analyzeTypeScript({
      content: validReadOnlyTool,
      sideEffectLevel: 'read_only',
    })
    const validation = runtime.validateTypeScriptTool({
      artifact: artifact(validReadOnlyTool),
      staticAnalysis: analysis,
    })

    expect(analysis).toMatchObject({
      passed: true,
      issues: [],
      risk_flags: [],
    })
    expect(validation).toMatchObject({
      success: true,
      output_json: {
        status: 'ok',
        metadata: {
          executable_in_production: false,
        },
      },
    })
  })

  it('rejects direct production mutation and missing schemas', () => {
    const runtime = new CapabilityTypeScriptToolRuntime()

    const analysis = runtime.analyzeTypeScript({
      content: `
        export const capabilityTool = {
          tool_key: 'bad',
          handler: async () => {
            const db = getDatabase()
            await db.updateTable('contact').set({ name: 'x' }).execute()
          },
        }
      `,
      sideEffectLevel: 'internal_write',
    })

    expect(analysis.passed).toBe(false)
    expect(analysis.issues).toEqual(
      expect.arrayContaining([
        'forbidden_direct_db_access',
        'missing_zod_schema',
        'missing_input_schema_export',
        'missing_output_schema_export',
        'missing_coreengine_dry_run_support',
        'missing_idempotency_support',
      ])
    )
  })

  it('requires dry-run and idempotency support for mutation-capable tools', () => {
    const runtime = new CapabilityTypeScriptToolRuntime()

    const missingDryRun = runtime.analyzeTypeScript({
      content: validReadOnlyTool.replace("risk: 'read_only'", "risk: 'mutation'"),
      sideEffectLevel: 'external_write',
    })
    const withDryRun = runtime.analyzeTypeScript({
      content: validMutatingDryRunTool,
      sideEffectLevel: 'external_write',
    })

    expect(missingDryRun.passed).toBe(false)
    expect(missingDryRun.issues).toEqual(
      expect.arrayContaining(['missing_coreengine_dry_run_support', 'missing_idempotency_support'])
    )
    expect(withDryRun.passed).toBe(true)
    expect(withDryRun.risk_flags).toEqual(['side_effect_candidate_requires_phase8_review'])
  })
})
