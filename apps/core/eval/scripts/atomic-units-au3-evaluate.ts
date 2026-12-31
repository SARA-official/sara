import { createPublicKey } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import dotenv from 'dotenv'
import { z } from 'zod'

import { atomicUnitAu3MeasuredCanarySchema } from '../atomic-units/AtomicUnitAu3MeasuredCanaryContracts'
import {
  representativeAdjudicationPacketSchema,
  representativeReviewPolicySchema,
  signedRepresentativeDispositionSchema,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudication'
import {
  representativeBlindReviewPacketSchemaV2,
  representativeInternalPacketSchemaV2,
  signedRepresentativeDispositionSchemaV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import {
  materializeAdjudicatedRepresentativeCorpora,
  materializeAdjudicatedRepresentativeCorporaV2,
} from '../atomic-units/RepresentativeEvidenceCorpusAdapter'
import { loadAtomicUnitAu3FixturePack } from '../atomic-units/AtomicUnitAu3FixtureRegistry'
import { loadMemoryFirewallM11Pack } from '../memory/MemoryFirewallCalibrationFixtureRegistry'
import { redactSensitiveErrorMessage } from '../../src/services/logging/SensitiveLogRedaction'
import { getRuntimeBuildMetadata } from '../../src/services/RuntimeInstanceHeartbeatService'
import { assertImmutablePromotionBuildMetadata } from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import { atomicUnitAu3BuildIdentityHash } from '../atomic-units/AtomicUnitAu3OperatorRunner'
import { loadOperatorTrustedReviewerRegistry } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceReviewerTrust'

dotenv.config({ path: resolve(process.cwd(), '../../.env'), override: false, quiet: true })
dotenv.config({ path: resolve(process.cwd(), '../../.env.local'), override: false, quiet: true })

function option(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1]?.trim() || null : null
}

function optionOrEnv(optionName: string, envName: string): string | null {
  return option(optionName) ?? process.env[envName]?.trim() ?? null
}

function requiredOptionOrEnv(optionName: string, envName: string): string {
  const value = optionOrEnv(optionName, envName)
  if (!value) throw new Error(`${optionName} or ${envName} is required.`)
  return value
}

function configureBuildManifest(): void {
  if (process.env.SARA_BUILD_METADATA_PATH?.trim()) return
  const candidate = resolve(process.cwd(), 'dist/runtime-build-metadata.json')
  if (existsSync(candidate)) process.env.SARA_BUILD_METADATA_PATH = candidate
}

const precomputedCanarySchema = z
  .object({
    stdout: z.string().min(1),
    wallClockMs: z.number().finite().min(0),
    capturedAt: z.string().datetime({ offset: true }),
    buildIdentityHash: z.string().regex(/^[a-f0-9]{64}$/),
    fixturePackHash: z.string().regex(/^[a-f0-9]{64}$/),
    measuredEvidence: atomicUnitAu3MeasuredCanarySchema,
  })
  .strict()

const precomputedCanariesSchema = z
  .object({
    initiative: precomputedCanarySchema.optional(),
    dam_document: precomputedCanarySchema.optional(),
    chat_explicit: precomputedCanarySchema.optional(),
    memory_firewall: precomputedCanarySchema.optional(),
  })
  .strict()

async function loadPrecomputedCanaries(path: string | null) {
  if (!path) return undefined
  const bytes = await readFile(resolve(path))
  if (bytes.byteLength > 2 * 1024 * 1024) {
    throw new Error('Precomputed canary input exceeds 2097152 bytes.')
  }
  return precomputedCanariesSchema.parse(JSON.parse(bytes.toString('utf8')))
}

async function loadBoundedJson(path: string | null): Promise<unknown | undefined> {
  if (!path) return undefined
  const bytes = await readFile(resolve(path))
  if (bytes.byteLength > 16 * 1024 * 1024) {
    throw new Error('Representative input exceeds 16777216 bytes.')
  }
  return JSON.parse(bytes.toString('utf8'))
}

function printHelp(): void {
  process.stdout.write(
    [
      'Usage: pnpm atomic-units:au3:evaluate --tenant-id ID --idempotency-key KEY --output PATH [options]',
      '',
      'Representative evidence options (all required together):',
      '  --adjudication-packet PATH',
      '  --signed-disposition PATH',
      '  --reviewer-public-key PATH',
      '  --review-policy PATH',
      '  --reviewer-packet PATH (required for v2)',
      '',
      'Signed evidence requires the operator-controlled SARA_AU3_TRUSTED_REVIEWER_REGISTRY_PATH and SARA_AU3_TRUSTED_REVIEWER_REGISTRY_SHA256 environment variables.',
      '',
      'Raw --representative-input and --memory-representative-input files are rejected.',
    ].join('\n') + '\n'
  )
}

async function loadAdjudicatedCorpora(tenantId: string, expectedBuildIdentityHash: string) {
  if (
    optionOrEnv('--representative-input', 'SARA_AU3_EVAL_REPRESENTATIVE_INPUT') ||
    optionOrEnv('--memory-representative-input', 'SARA_M11_EVAL_REPRESENTATIVE_INPUT')
  ) {
    throw new Error(
      'Raw representative corpus input is not accepted; provide signed adjudication artifacts.'
    )
  }
  const packetPath = optionOrEnv('--adjudication-packet', 'SARA_AU3_EVAL_ADJUDICATION_PACKET')
  const dispositionPath = optionOrEnv('--signed-disposition', 'SARA_AU3_EVAL_SIGNED_DISPOSITION')
  const publicKeyPath = optionOrEnv('--reviewer-public-key', 'SARA_AU3_EVAL_REVIEWER_PUBLIC_KEY')
  const reviewPolicyPath = optionOrEnv('--review-policy', 'SARA_AU3_EVAL_REVIEW_POLICY')
  const reviewerPacketPath = optionOrEnv('--reviewer-packet', 'SARA_AU3_EVAL_REVIEWER_PACKET')
  const supplied = [packetPath, dispositionPath, publicKeyPath, reviewPolicyPath].filter(
    Boolean
  ).length
  if (supplied === 0) return undefined
  if (supplied !== 4) {
    throw new Error(
      'Signed representative adjudication requires packet, disposition, trusted review policy, and key.'
    )
  }
  const publicKeyBytes = await readFile(resolve(publicKeyPath!))
  if (publicKeyBytes.byteLength > 64 * 1024) {
    throw new Error('Reviewer public key exceeds 65536 bytes.')
  }
  const { content_hash: au3PackHash } = await loadAtomicUnitAu3FixturePack()
  const { content_hash: m11PackHash } = await loadMemoryFirewallM11Pack()
  const trustedReviewerRegistry = await loadOperatorTrustedReviewerRegistry({
    expectedTenantId: tenantId,
    expectedBuildIdentityHash,
  })
  const packetValue = await loadBoundedJson(packetPath)
  const publicKey = createPublicKey(publicKeyBytes)
  const reviewPolicy = representativeReviewPolicySchema.parse(
    await loadBoundedJson(reviewPolicyPath)
  )
  if (
    packetValue &&
    typeof packetValue === 'object' &&
    'schema' in packetValue &&
    packetValue.schema === 'sara.atomic-unit.representative-internal-adjudication-packet.v2'
  ) {
    if (!reviewerPacketPath) {
      throw new Error('V2 signed adjudication requires --reviewer-packet.')
    }
    return materializeAdjudicatedRepresentativeCorporaV2({
      internalPacket: representativeInternalPacketSchemaV2.parse(packetValue),
      reviewerPacket: representativeBlindReviewPacketSchemaV2.parse(
        await loadBoundedJson(reviewerPacketPath)
      ),
      disposition: signedRepresentativeDispositionSchemaV2.parse(
        await loadBoundedJson(dispositionPath)
      ),
      publicKey,
      au3PackHash,
      m11PackHash,
      reviewPolicy,
      trustedReviewerRegistry,
      expectedTenantId: tenantId,
      expectedBuildIdentityHash,
    })
  }
  if (reviewerPacketPath) {
    throw new Error('--reviewer-packet is accepted only with a v2 adjudication packet.')
  }
  return materializeAdjudicatedRepresentativeCorpora({
    packet: representativeAdjudicationPacketSchema.parse(packetValue),
    disposition: signedRepresentativeDispositionSchema.parse(
      await loadBoundedJson(dispositionPath)
    ),
    publicKey,
    au3PackHash,
    m11PackHash,
    reviewPolicy,
    trustedReviewerRegistry,
    expectedTenantId: tenantId,
    expectedBuildIdentityHash,
  })
}

async function main(): Promise<void> {
  if (process.argv.includes('--help')) {
    printHelp()
    return
  }
  configureBuildManifest()
  const currentBuildIdentityHash = atomicUnitAu3BuildIdentityHash(
    assertImmutablePromotionBuildMetadata(getRuntimeBuildMetadata())
  )
  const tenantId = requiredOptionOrEnv('--tenant-id', 'SARA_AU3_EVAL_TENANT_ID')
  const userId = optionOrEnv('--user-id', 'SARA_AU3_EVAL_USER_ID')
  const idempotencyKey = requiredOptionOrEnv('--idempotency-key', 'SARA_AU3_EVAL_IDEMPOTENCY_KEY')
  const outputPath = requiredOptionOrEnv('--output', 'SARA_AU3_EVAL_OUTPUT_PATH')
  const precomputed = await loadPrecomputedCanaries(
    optionOrEnv('--canary-input', 'SARA_AU3_EVAL_CANARY_INPUT')
  )
  const timeoutRaw = optionOrEnv('--timeout-ms', 'SARA_AU3_EVAL_CANARY_TIMEOUT_MS')
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : undefined
  const adjudicatedCorpora = await loadAdjudicatedCorpora(tenantId, currentBuildIdentityHash)

  const [
    { closeDatabase, getDatabase },
    { closeRedisConnection },
    { runWithDatabaseTenantContext },
    { AtomicUnitAu3OperatorRunner },
    { ToolBrokerEvaluationService },
  ] = await Promise.all([
    import('../../src/config/database'),
    import('../../src/config/redis'),
    import('../../src/services/DatabaseTenantContext'),
    import('../atomic-units/AtomicUnitAu3OperatorRunner'),
    import('../../src/toolbroker/rollout/ToolBrokerEvaluationService'),
  ])
  const database = getDatabase()
  try {
    const result = await runWithDatabaseTenantContext(
      {
        tenantId,
        userId,
        tenantRole: 'admin',
        isPlatformAdmin: false,
      },
      () =>
        new AtomicUnitAu3OperatorRunner(new ToolBrokerEvaluationService(database as any)).run({
          tenantId,
          idempotencyKey,
          outputPath,
          coreWorkingDirectory: process.cwd(),
          ...(timeoutMs === undefined ? {} : { canaryTimeoutMs: timeoutMs }),
          ...(precomputed ? { precomputedCanaries: precomputed } : {}),
          ...(adjudicatedCorpora ? { adjudicatedCorpora } : {}),
        })
    )
    process.stdout.write(
      `${JSON.stringify(
        {
          schema: result.report.schema,
          run_id: result.report.run_id,
          status: result.report.status,
          build: result.report.build,
          au3_status: result.report.reports.au3.status,
          m11_status: result.report.reports.m11.status,
          exact_observation_count: result.report.canonical_evaluation.exact_observation_count,
          capability_scorecards_created:
            result.report.canonical_evaluation.capability_scorecards_created,
          capability_local_scorecards_emitted:
            result.report.canonical_evaluation.capability_local_scorecards_emitted,
          capability_local_decisions: [
            ...result.report.reports.au3.capability_scorecards.map((scorecard) => ({
              capability: scorecard.source_family,
              status: scorecard.status,
              decision: scorecard.decision,
            })),
            ...result.report.reports.m11.capability_scorecards.map((scorecard) => ({
              capability: scorecard.capability,
              status: scorecard.status,
              decision: scorecard.status === 'passed' ? 'shadow_eligible' : 'retain_shadow',
            })),
          ],
          consumer_promotion_allowed: result.report.safety.consumer_promotion_allowed,
          rollout_mutated: result.report.safety.rollout_mutated,
          limitations: result.report.limitations,
          artifact_hash: result.report.artifact_hash,
          artifact_path: result.artifact.path,
          artifact_file_hash: result.artifact.file_hash,
          artifact_sha256_path: result.artifact.sha256_path,
        },
        null,
        2
      )}\n`
    )
    if (result.report.status === 'failed') process.exitCode = 1
    else if (result.report.status === 'incomplete') process.exitCode = 2
  } finally {
    await Promise.allSettled([closeRedisConnection(), closeDatabase()])
  }
}

void main().catch((error) => {
  process.stderr.write(`${redactSensitiveErrorMessage(error)}\n`)
  process.exitCode = 1
})
