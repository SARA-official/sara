import { createHash } from 'node:crypto'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { z } from 'zod'

import { c0ClosureBuildProofSchema } from '../../src/toolbroker/rollout/C0ClosureBuildVerifier'
import { c0OperationalEvidenceSchema } from './C0OperationalEvidence'

const MAX_CLOSURE_REPORT_BYTES = 512 * 1024
const bounded = (maximum: number) => z.string().trim().min(1).max(maximum)

export const c0ClosureReportSchema = z
  .object({
    schema: z.literal('sara.toolbroker.c0-closure-report.v1'),
    closure_id: z.string().regex(/^[a-f0-9]{64}$/),
    artifact_hash: z.string().regex(/^[a-f0-9]{64}$/),
    captured_at: z.string().datetime(),
    status: z.literal('passed'),
    pack_key: bounded(200),
    pack_version: bounded(100),
    pack_hash: z.string().regex(/^[a-f0-9]{64}$/),
    operational_evidence_hash: z.string().regex(/^[a-f0-9]{64}$/),
    persistence_state: z.enum(['created', 'reused', 'mixed']),
    scorecard: z.record(z.string(), z.unknown()),
    operational_evidence: c0OperationalEvidenceSchema,
    build_proof: z
      .object({
        before: c0ClosureBuildProofSchema,
        after: c0ClosureBuildProofSchema,
      })
      .strict(),
    eval_runs: z
      .array(
        z
          .object({
            fixture_key: bounded(200),
            capability_id: bounded(200),
            capability_version: bounded(100),
            eval_run_id: z.string().uuid(),
            verdict: z.string().nullable(),
            critical_regression: z.boolean(),
          })
          .strict()
      )
      .min(1)
      .max(100),
    capability_scorecards: z
      .array(
        z
          .object({
            capability_id: bounded(200),
            capability_version: bounded(100),
            scorecard_id: z.string().uuid(),
            status: z.literal('passed'),
          })
          .strict()
      )
      .min(1)
      .max(20),
    rollout_mutated: z.literal(false),
  })
  .strict()

export type C0ClosureReport = z.infer<typeof c0ClosureReportSchema>

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

export function buildC0ClosureReport(input: {
  tenantId: string
  idempotencyKey: string
  capturedAt?: string
  result: {
    scorecard: unknown
    operational_evidence: unknown
    build_proof: unknown
    promotion: {
      pack_key: string
      pack_version: string
      pack_hash: string
      operational_evidence_hash: string | null
      persistence_state: 'created' | 'reused' | 'mixed'
      eval_runs: unknown
      capability_scorecards: unknown
    }
  }
}): C0ClosureReport {
  if (!input.result.promotion.operational_evidence_hash) {
    throw new Error('The closure report requires operational evidence.')
  }
  const closureId = createHash('sha256')
    .update(
      canonicalJson({
        tenant_id: input.tenantId,
        idempotency_key: input.idempotencyKey,
        pack_hash: input.result.promotion.pack_hash,
        operational_evidence_hash: input.result.promotion.operational_evidence_hash,
        build_identity_hash: (input.result.build_proof as any)?.after?.identity_hash ?? null,
      })
    )
    .digest('hex')
  const payload = {
    schema: 'sara.toolbroker.c0-closure-report.v1' as const,
    closure_id: closureId,
    captured_at: input.capturedAt ?? new Date().toISOString(),
    status: 'passed' as const,
    pack_key: input.result.promotion.pack_key,
    pack_version: input.result.promotion.pack_version,
    pack_hash: input.result.promotion.pack_hash,
    operational_evidence_hash: input.result.promotion.operational_evidence_hash,
    persistence_state: input.result.promotion.persistence_state,
    scorecard: input.result.scorecard,
    operational_evidence: input.result.operational_evidence,
    build_proof: input.result.build_proof,
    eval_runs: input.result.promotion.eval_runs,
    capability_scorecards: input.result.promotion.capability_scorecards,
    rollout_mutated: false as const,
  }
  const artifactHash = createHash('sha256').update(canonicalJson(payload)).digest('hex')
  return c0ClosureReportSchema.parse({ ...payload, artifact_hash: artifactHash })
}

export async function writeC0ClosureReport(input: {
  report: C0ClosureReport
  repositoryRoot: string
  outputPath?: string | null
}): Promise<{ path: string; bytes: number }> {
  const serialized = `${JSON.stringify(input.report, null, 2)}\n`
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes > MAX_CLOSURE_REPORT_BYTES) {
    throw new Error(`C0 closure report exceeds ${MAX_CLOSURE_REPORT_BYTES} bytes.`)
  }
  const path = input.outputPath
    ? resolve(input.outputPath)
    : resolve(
        input.repositoryRoot,
        'tmp/tool-broker-c0',
        `${input.report.captured_at.replace(/[:.]/g, '-')}-${input.report.closure_id}.json`
      )
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${process.pid}.tmp`
  await writeFile(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600 })
  await rename(temporaryPath, path)
  return { path, bytes }
}
