import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  DEFAULT_M6_FORENSIC_BENCHMARK_PACK_PATH,
  loadM6ForensicBenchmarkPack,
} from './M6ForensicBenchmarkFixtureRegistry'

describe('M6ForensicBenchmarkFixtureRegistry', () => {
  it('loads a locked, immutable, provider-neutral pack with every required scenario', async () => {
    const { pack, content_hash } = await loadM6ForensicBenchmarkPack()

    expect(content_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(pack.execution_policy).toEqual(
      expect.objectContaining({ promotion_allowed: false, cleanup_required: true })
    )
    expect(new Set(pack.fixtures.map((fixture) => fixture.input.lifecycle_path))).toEqual(
      new Set([
        'complete_chain',
        'legacy_source_file_fallback',
        'blank_signature_abstention',
        'cancel_late_result',
        'restart_resume',
        'reproducibility_replay',
      ])
    )
    expect(
      pack.fixtures.every(
        (fixture) =>
          fixture.provenance.provider_neutral &&
          fixture.provenance.eval_only &&
          fixture.provenance.source === 'synthetic_redacted'
      )
    ).toBe(true)
    expect(Object.isFrozen(pack)).toBe(true)
    expect(Object.isFrozen(pack.fixtures)).toBe(true)
  })

  it('rejects a tampered pack against the checked-in lock', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sara-m6-forensic-'))
    try {
      const packPath = join(directory, 'pack.json')
      const raw = JSON.parse(await readFile(DEFAULT_M6_FORENSIC_BENCHMARK_PACK_PATH, 'utf8'))
      raw.fixtures[0].scenario_class = 'tampered_scenario'
      await writeFile(packPath, JSON.stringify(raw))

      await expect(
        loadM6ForensicBenchmarkPack({
          packPath,
          lockPath: join(
            DEFAULT_M6_FORENSIC_BENCHMARK_PACK_PATH,
            '..',
            'tool-broker-m6-forensic.v1.lock.json'
          ),
        })
      ).rejects.toThrow(/lock does not match|lock mismatch/)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('rejects real email domains in custom packs', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sara-m6-forensic-redaction-'))
    try {
      const packPath = join(directory, 'pack.json')
      const raw = JSON.parse(await readFile(DEFAULT_M6_FORENSIC_BENCHMARK_PACK_PATH, 'utf8'))
      raw.fixtures[0].scenario_class = 'Production identity at operator@real-domain.invalid'
      await writeFile(packPath, JSON.stringify(raw))

      await expect(loadM6ForensicBenchmarkPack({ packPath, lockPath: null })).rejects.toThrow(
        /forbidden email/
      )
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
