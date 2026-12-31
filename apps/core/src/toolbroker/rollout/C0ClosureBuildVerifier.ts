import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { z } from 'zod'

import { getRuntimeBuildMetadata } from '../../services/RuntimeInstanceHeartbeatService'
import { assertImmutablePromotionBuildMetadata } from './PromotionBuildProvenance'

const execFileAsync = promisify(execFile)
const hash = z.string().regex(/^[a-f0-9]{64}$/)
const commit = z.string().regex(/^[a-f0-9]{40}$/)
const buildIdentitySchema = z.object({
  service_version: z.string().trim().min(1).max(100),
  build_commit: commit,
  build_time: z.string().datetime(),
  build_dirty: z.literal(false),
  capability_registry_digest: hash,
  metadata_source: z.literal('bundle_manifest'),
})

export const c0ClosureBuildProofSchema = z
  .object({
    schema: z.literal('sara.toolbroker.c0-build-proof.v1'),
    captured_at: z.string().datetime(),
    identity_hash: hash,
    local_git: z
      .object({
        head: commit,
        clean: z.literal(true),
      })
      .strict(),
    bundle: buildIdentitySchema,
    core: buildIdentitySchema,
    worker: buildIdentitySchema.extend({
      process_name: z.string().trim().min(1).max(200),
      last_seen_at: z.string().datetime(),
    }),
  })
  .strict()

export type C0ClosureBuildProof = z.infer<typeof c0ClosureBuildProofSchema>

export interface C0WorkerBuildSnapshot {
  process_name: string
  last_seen_at: string | Date
  status: string
  config: unknown
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

function exactBuildIdentity(value: unknown, label: string) {
  const parsed = buildIdentitySchema.safeParse(value)
  if (!parsed.success) throw new Error(`${label} does not expose clean immutable build metadata.`)
  return parsed.data
}

function assertSameBuild(
  expected: z.infer<typeof buildIdentitySchema>,
  actual: z.infer<typeof buildIdentitySchema>,
  label: string
): void {
  for (const key of [
    'service_version',
    'build_commit',
    'build_time',
    'build_dirty',
    'capability_registry_digest',
    'metadata_source',
  ] as const) {
    if (expected[key] !== actual[key]) {
      throw new Error(`${label} build identity differs from the closure bundle at ${key}.`)
    }
  }
}

async function defaultGit(args: string[], cwd: string): Promise<string> {
  const result = await execFileAsync('git', args, { cwd, maxBuffer: 1_000_000 })
  return result.stdout.trim()
}

async function defaultCoreHealth(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error(`Core health returned HTTP ${response.status}.`)
  return response.json()
}

/** Verifies the immutable build across source, API, and worker before and after collection. */
export class C0ClosureBuildVerifier {
  constructor(
    private readonly options: {
      repositoryRoot: string
      coreHealthUrl: string
      loadWorkerBuild: () => Promise<C0WorkerBuildSnapshot | null>
      maximumWorkerHeartbeatAgeMs?: number
      now?: () => Date
      runGit?: (args: string[], cwd: string) => Promise<string>
      loadCoreHealth?: (url: string) => Promise<unknown>
      loadBundle?: typeof getRuntimeBuildMetadata
    }
  ) {}

  async verify(): Promise<C0ClosureBuildProof> {
    const now = this.options.now?.() ?? new Date()
    const bundleRaw = assertImmutablePromotionBuildMetadata(
      (this.options.loadBundle ?? getRuntimeBuildMetadata)()
    )
    const bundle = exactBuildIdentity(bundleRaw, 'Closure bundle')
    const runGit = this.options.runGit ?? defaultGit
    const [head, worktree, coreHealth, workerSnapshot] = await Promise.all([
      runGit(['rev-parse', 'HEAD'], this.options.repositoryRoot),
      runGit(['status', '--porcelain', '--untracked-files=normal'], this.options.repositoryRoot),
      (this.options.loadCoreHealth ?? defaultCoreHealth)(this.options.coreHealthUrl),
      this.options.loadWorkerBuild(),
    ])
    if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('Git HEAD is not an immutable commit hash.')
    if (worktree.length > 0) throw new Error('The C0 closure requires a clean Git worktree.')
    if (head !== bundle.build_commit) {
      throw new Error('Git HEAD does not match the immutable closure bundle commit.')
    }

    const coreRecord = coreHealth as Record<string, unknown>
    if (coreRecord.status !== 'ok') throw new Error('Core health is not healthy.')
    const core = exactBuildIdentity(coreRecord.build, 'Core health')
    assertSameBuild(bundle, core, 'Core')

    if (!workerSnapshot || workerSnapshot.status !== 'running') {
      throw new Error('No running Core worker heartbeat is available.')
    }
    const workerLastSeen = new Date(workerSnapshot.last_seen_at)
    if (!Number.isFinite(workerLastSeen.getTime())) {
      throw new Error('The Core worker heartbeat timestamp is invalid.')
    }
    if (
      now.getTime() - workerLastSeen.getTime() >
      (this.options.maximumWorkerHeartbeatAgeMs ?? 90_000)
    ) {
      throw new Error('The Core worker heartbeat is stale.')
    }
    const worker = exactBuildIdentity(workerSnapshot.config, 'Core worker heartbeat')
    assertSameBuild(bundle, worker, 'Core worker')

    const workerProof = {
      ...worker,
      process_name: workerSnapshot.process_name,
      last_seen_at: workerLastSeen.toISOString(),
    }
    const identity = {
      local_git: { head, clean: true as const },
      bundle,
      core,
      worker: workerProof,
    }
    const identityHash = createHash('sha256')
      .update(
        canonicalJson({
          local_git: identity.local_git,
          bundle,
          core,
          worker: { ...worker, process_name: workerSnapshot.process_name },
        })
      )
      .digest('hex')
    return c0ClosureBuildProofSchema.parse({
      schema: 'sara.toolbroker.c0-build-proof.v1',
      captured_at: now.toISOString(),
      identity_hash: identityHash,
      ...identity,
    })
  }
}
