import { describe, expect, it } from 'vitest'

import { C0ClosureBuildVerifier } from './C0ClosureBuildVerifier'

const build = {
  service_version: '1.0.0',
  build_commit: 'a'.repeat(40),
  build_time: '2026-07-12T00:00:00.000Z',
  build_dirty: false as const,
  capability_registry_digest: 'b'.repeat(64),
  metadata_source: 'bundle_manifest' as const,
}

function verifier(overrides: Record<string, unknown> = {}) {
  return new C0ClosureBuildVerifier({
    repositoryRoot: '/repo',
    coreHealthUrl: 'https://core.example/health',
    now: () => new Date('2026-07-12T00:01:00.000Z'),
    loadBundle: () => build,
    runGit: async (args: string[], _cwd: string) =>
      args[0] === 'rev-parse' ? build.build_commit : '',
    loadCoreHealth: async () => ({ status: 'ok', build }),
    loadWorkerBuild: async () => ({
      process_name: 'sara-core-worker-dev',
      last_seen_at: '2026-07-12T00:00:45.000Z',
      status: 'running',
      config: build,
    }),
    ...overrides,
  } as any)
}

describe('C0ClosureBuildVerifier', () => {
  it('binds Git, bundle, Core, and worker to one identity', async () => {
    const proof = await verifier().verify()
    expect(proof.local_git).toEqual({ head: build.build_commit, clean: true })
    expect(proof.core.build_commit).toBe(build.build_commit)
    expect(proof.worker.build_commit).toBe(build.build_commit)
    expect(proof.identity_hash).toMatch(/^[a-f0-9]{64}$/)
  })

  it('fails closed on a dirty worktree', async () => {
    await expect(
      verifier({
        runGit: async (args: string[]) =>
          args[0] === 'rev-parse' ? build.build_commit : ' M src/file.ts',
      }).verify()
    ).rejects.toThrow('clean Git worktree')
  })

  it('fails closed on Core build drift', async () => {
    await expect(
      verifier({
        loadCoreHealth: async () => ({
          status: 'ok',
          build: { ...build, build_commit: 'c'.repeat(40) },
        }),
      }).verify()
    ).rejects.toThrow('Core build identity differs')
  })

  it('fails closed on a stale worker heartbeat', async () => {
    await expect(
      verifier({
        loadWorkerBuild: async () => ({
          process_name: 'worker',
          last_seen_at: '2026-07-11T23:00:00.000Z',
          status: 'running',
          config: build,
        }),
      }).verify()
    ).rejects.toThrow('heartbeat is stale')
  })
})
