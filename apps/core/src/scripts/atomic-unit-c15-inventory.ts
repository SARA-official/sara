import { createHash, createPrivateKey } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import {
  ATOMIC_UNIT_C15_SCAN_REPORT_SCHEMA,
  ATOMIC_UNIT_C15_SCAN_REPORT_ARTIFACT_KIND,
  c15ScanArtifactHash,
  publishC15MeasuredEvidence,
  scanC15RepositoryAccess,
} from '../services/atomic-units/AtomicUnitC15RepositoryAccessInventory'
import { normalizeAtomicUnitAu7Scope } from '../services/atomic-units/AtomicUnitAu7Governance'

interface Arguments {
  readonly repositoryRoot: string
  readonly family: string
  readonly publish: boolean
  readonly values: ReadonlyMap<string, string>
}

const SCOPE_ARGUMENTS = [
  '--tenant-id',
  '--consumer-id',
  '--family',
  '--profile-id',
  '--label-key',
  '--source-class',
  '--capability-id',
  '--capability-version',
] as const

const ALLOWED_ARGUMENTS = new Set([
  '--repo',
  '--publish',
  '--retirement-revision',
  '--evidence-refs',
  '--eval-run-id',
  '--scorecard-id',
  '--signing-key-file',
  '--producer-id',
  '--key-id',
  ...SCOPE_ARGUMENTS,
])

function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>()
  let publish = false
  for (let index = 0; index < argv.length; index += 1) {
    const current = argv[index]
    if (current === '--publish') {
      if (publish) throw new Error('--publish may be supplied only once.')
      publish = true
      continue
    }
    if (!current?.startsWith('--') || !ALLOWED_ARGUMENTS.has(current) || values.has(current)) {
      throw new Error(`Unexpected or duplicate argument: ${current ?? ''}`)
    }
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${current}.`)
    values.set(current, value)
    index += 1
  }
  const family = values.get('--family')?.trim()
  if (!family) throw new Error('--family is required for every scan.')
  const scriptDirectory = dirname(
    resolve(process.argv[1] ?? 'src/scripts/atomic-unit-c15-inventory.ts')
  )
  return {
    repositoryRoot: resolve(values.get('--repo') ?? resolve(scriptDirectory, '../../../../')),
    family,
    publish,
    values,
  }
}

function required(values: ReadonlyMap<string, string>, key: string): string {
  const value = values.get(key)?.trim()
  if (!value) throw new Error(`${key} is required with --publish.`)
  return value
}

function sourceRevision(repositoryRoot: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

async function writeCompleteJson(value: unknown): Promise<void> {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

async function publishReport(
  args: Arguments,
  report: Awaited<ReturnType<typeof scanC15RepositoryAccess>>,
  onRawPersisted: (raw: { artifact_id: string; artifact_hash: string }) => void
) {
  const scope = report.scope
  if (!scope) throw new Error('Publishing requires an exact normalized tenant scope.')
  const evalRunId = args.values.get('--eval-run-id')?.trim() || null
  const scorecardId = args.values.get('--scorecard-id')?.trim() || null
  if ((evalRunId === null) === (scorecardId === null)) {
    throw new Error('Supply exactly one of --eval-run-id or --scorecard-id.')
  }
  const { ToolBrokerEvaluationService } =
    await import('../toolbroker/rollout/ToolBrokerEvaluationService')
  const { getDatabase } = await import('../config/database')
  const db = getDatabase()
  const {
    DurableAtomicUnitLegacyRetirementEvidenceVerifier,
    KyselyAtomicUnitC15EvidenceStore,
    FileAtomicUnitC15TrustRegistryProvider,
    currentAtomicUnitC15BuildIdentityHash,
  } = await import('../services/atomic-units/AtomicUnitLegacyRetirementEvidence')
  const evaluations = new ToolBrokerEvaluationService(db)
  const rawHash = c15ScanArtifactHash(report)
  const raw = await evaluations.persistEvaluationArtifact({
    tenantId: scope.tenantId,
    capabilityId: scope.capabilityId,
    capabilityVersion: scope.capabilityVersion,
    evalRunId,
    scorecardId,
    artifactKind: ATOMIC_UNIT_C15_SCAN_REPORT_ARTIFACT_KIND,
    schemaVersion: ATOMIC_UNIT_C15_SCAN_REPORT_SCHEMA,
    idempotencyKey: `c15-scan:${createHash('sha256')
      .update(`${rawHash}\0${evalRunId ?? scorecardId}`)
      .digest('hex')}`,
    artifact: report,
    artifactHash: rawHash,
    provenance: { schema: 'sara.atomic-unit-c15-unsigned-scan.v1' },
  })
  const rawArtifact = { artifact_id: raw.id, artifact_hash: raw.artifact_hash }
  onRawPersisted(rawArtifact)
  if (
    report.status !== 'measured' ||
    report.class_results.direct_reader.direct_access_count !== 0 ||
    report.class_results.direct_writer.direct_access_count !== 0 ||
    report.unresolved_reference_count !== 0
  ) {
    return { rawArtifact, evidenceRefs: [], acceptance: 'not_acceptable' as const }
  }
  const completionArgs = [
    '--signing-key-file',
    '--producer-id',
    '--key-id',
    '--retirement-revision',
    '--evidence-refs',
  ]
  if (completionArgs.some((name) => !args.values.get(name)?.trim())) {
    return {
      rawArtifact,
      evidenceRefs: [],
      acceptance: 'not_acceptable' as const,
      reason:
        'A zero scan requires prior signed evidence, a retirement revision, and operator signing inputs.',
    }
  }
  const revision = Number(required(args.values, '--retirement-revision'))
  if (!Number.isSafeInteger(revision) || revision <= 0)
    throw new Error('Invalid --retirement-revision.')
  const evidenceRefs = required(args.values, '--evidence-refs')
    .split(',')
    .map((ref) => ref.trim())
  const key = createPrivateKey(await readFile(required(args.values, '--signing-key-file')))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('C15 producer key must be Ed25519.')
  const repositoryHead = sourceRevision(args.repositoryRoot)
  const { getRuntimeBuildMetadata } = await import('../services/RuntimeInstanceHeartbeatService')
  const build = getRuntimeBuildMetadata()
  if (
    !repositoryHead ||
    repositoryHead !== report.source_revision ||
    build.metadata_source !== 'bundle_manifest' ||
    build.build_dirty !== false ||
    build.build_commit !== repositoryHead ||
    execFileSync('git', ['status', '--porcelain'], {
      cwd: args.repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  ) {
    throw new Error(
      'C15 acceptance requires a clean repository at the exact immutable runtime build commit after scanning.'
    )
  }
  const verifier = new DurableAtomicUnitLegacyRetirementEvidenceVerifier(
    new KyselyAtomicUnitC15EvidenceStore(db),
    new FileAtomicUnitC15TrustRegistryProvider()
  )
  if (report.build_identity_hash !== currentAtomicUnitC15BuildIdentityHash()) {
    throw new Error('Runtime build identity changed during the C15 scan.')
  }
  const published = await publishC15MeasuredEvidence({
    report,
    scope,
    retirementRevision: revision,
    existingEvidenceRefs: evidenceRefs,
    verifier,
    persist: (artifact) => evaluations.persistEvaluationArtifact(artifact),
    evalRunId,
    scorecardId,
    producerId: required(args.values, '--producer-id'),
    keyId: required(args.values, '--key-id'),
    signingKey: key,
    clock: () => new Date(),
  })
  return { rawArtifact, ...published }
}

async function main(): Promise<void> {
  const args = parseArguments(process.argv.slice(2))
  let scope = null
  let buildIdentityHash: string | null = null
  if (args.publish) {
    scope = normalizeAtomicUnitAu7Scope({
      tenantId: required(args.values, '--tenant-id'),
      consumerId: required(args.values, '--consumer-id'),
      objectFamily: args.family,
      profileId: required(args.values, '--profile-id'),
      labelKey: required(args.values, '--label-key'),
      sourceClass: required(args.values, '--source-class'),
      capabilityId: required(args.values, '--capability-id'),
      capabilityVersion: required(args.values, '--capability-version'),
    })
    try {
      const { currentAtomicUnitC15BuildIdentityHash } =
        await import('../services/atomic-units/AtomicUnitLegacyRetirementEvidence')
      buildIdentityHash = currentAtomicUnitC15BuildIdentityHash()
    } catch {
      /* Raw measurement remains publishable without an immutable runtime build. */
    }
  }

  const report = await scanC15RepositoryAccess({
    repositoryRoot: args.repositoryRoot,
    family: args.family,
    scope,
    sourceRevision: sourceRevision(args.repositoryRoot),
    buildIdentityHash,
  })
  if (args.publish) {
    let rawArtifact: { artifact_id: string; artifact_hash: string } | null = null
    try {
      const persisted = await publishReport(args, report, (raw) => {
        rawArtifact = raw
      })
      await writeCompleteJson({ report, published: persisted })
    } catch (error) {
      await writeCompleteJson({
        report,
        raw_artifact: rawArtifact,
        publication_error: error instanceof Error ? error.message : String(error),
      })
      process.exitCode = 1
    }
  } else {
    await writeCompleteJson(report)
  }
  if (report.status === 'failed') process.exitCode = 1
}

main().catch(async (error: unknown) => {
  await writeCompleteJson({
    schema: ATOMIC_UNIT_C15_SCAN_REPORT_SCHEMA,
    status: 'failed',
    acceptance: 'not_acceptable',
    acceptance_reasons: [
      error instanceof Error ? error.message : 'Unknown scanner or publisher error.',
    ],
    direct_reader_count: null,
    direct_writer_count: null,
    unresolved_reference_count: null,
    findings: [],
  })
  process.exitCode = 1
})
