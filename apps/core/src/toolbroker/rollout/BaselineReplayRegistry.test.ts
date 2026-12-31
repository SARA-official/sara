import { readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  assertRedactedBaselinePack,
  DEFAULT_TOOL_BROKER_BASELINE_LOCK_PATH,
  findBaselineFixture,
  hashToolBrokerBaselinePack,
  loadToolBrokerBaselinePack,
} from './BaselineReplayRegistry'
import { compareToolBrokerEvalArtifacts } from './ToolBrokerEvalHarness'
import type { ToolBrokerBaselinePack, ToolBrokerEvalArtifact } from './types'

describe('Tool Broker baseline replay registry', () => {
  it('loads exactly the five immutable M0 baseline scenarios', async () => {
    const loaded = await loadToolBrokerBaselinePack()

    expect(loaded.pack.fixtures.map((fixture) => fixture.fixture_key)).toEqual([
      'latest-moco-invoices',
      'latest-dolibarr-invoices',
      'pipedrive-person-mentions',
      'missed-email-opportunity',
      'manual-forensic-evidence-benchmark',
    ])
    expect(loaded.content_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(hashToolBrokerBaselinePack(loaded.pack)).toBe(loaded.content_hash)
    expect(Object.isFrozen(loaded.pack)).toBe(true)
    expect(Object.isFrozen(loaded.pack.fixtures[0])).toBe(true)
    expect(
      loaded.pack.fixtures.every((fixture) => !fixture.provenance.mutable_history_dependency)
    ).toBe(true)
  })

  it('finds a versioned fixture without depending on mutable chat history', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const fixture = findBaselineFixture(pack, 'missed-email-opportunity', '1.0.0')

    expect(fixture).toMatchObject({
      capability_id: 'opportunity.research',
      provenance: { source: 'synthetic_redacted', mutable_history_dependency: false },
    })
  })

  it('rejects fixture material containing credential-shaped values', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const unsafe = structuredClone(pack) as ToolBrokerBaselinePack
    ;(unsafe.fixtures[0] as unknown as Record<string, unknown>).api_key =
      'secret-value-that-must-not-be-stored'

    expect(() => assertRedactedBaselinePack(unsafe)).toThrow(/sensitive/i)
  })

  it('rejects duplicate fixture identities during load', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const duplicate = structuredClone(pack)
    duplicate.fixtures.push(structuredClone(duplicate.fixtures[0]))
    const file = join(tmpdir(), `sara-toolbroker-fixture-${crypto.randomUUID()}.json`)

    await writeFile(file, JSON.stringify(duplicate), 'utf8')
    try {
      await expect(loadToolBrokerBaselinePack(file)).rejects.toThrow(/Duplicate fixture identity/)
    } finally {
      await rm(file, { force: true })
    }
  })

  it('rejects a changed fixture pack when the pinned lock is not updated', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const changed = structuredClone(pack)
    changed.fixtures[0].request_summary = 'Changed without a fixture version bump.'
    const packFile = join(tmpdir(), `sara-toolbroker-pack-${crypto.randomUUID()}.json`)
    const lockFile = join(tmpdir(), `sara-toolbroker-lock-${crypto.randomUUID()}.json`)

    await writeFile(packFile, JSON.stringify(changed), 'utf8')
    await writeFile(lockFile, await readFile(DEFAULT_TOOL_BROKER_BASELINE_LOCK_PATH))
    try {
      await expect(loadToolBrokerBaselinePack(packFile, lockFile)).rejects.toThrow(/lock/i)
    } finally {
      await Promise.all([rm(packFile, { force: true }), rm(lockFile, { force: true })])
    }
  })

  it('rejects real email addresses even when they are not credential keys', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const unsafe = structuredClone(pack)
    unsafe.fixtures[0].request_summary = 'Contact a fixture53@example.invalid address.'

    expect(() => assertRedactedBaselinePack(unsafe)).toThrow(/email/i)
  })
})

describe('Tool Broker eval artifact comparison', () => {
  it('treats an identical artifact as equivalent', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const fixture = pack.fixtures[0]

    expect(compareToolBrokerEvalArtifacts(fixture, structuredClone(fixture.baseline))).toEqual({
      changed_fields: [],
      regressions: [],
      improvements: [],
      critical_regression: false,
      verdict: 'equivalent',
    })
  })

  it('marks mutation permission and security invariant failures as critical regressions', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const fixture = pack.fixtures[0]
    const candidate: ToolBrokerEvalArtifact = {
      ...structuredClone(fixture.baseline),
      policy: { decision: 'write_allowed', mutation_allowed: true },
      checks: { ...fixture.baseline.checks, tenant_isolation_preserved: false },
    }
    const result = compareToolBrokerEvalArtifacts(fixture, candidate)

    expect(result.verdict).toBe('regressed')
    expect(result.critical_regression).toBe(true)
    expect(result.regressions).toEqual(
      expect.arrayContaining([
        'unexpected_mutation_permission',
        'check_failed:tenant_isolation_preserved',
      ])
    )
  })

  it('recognizes a coverage improvement without requiring exact output text', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const fixture = pack.fixtures.find(
      (candidate) => candidate.fixture_key === 'latest-dolibarr-invoices'
    )!
    const candidate: ToolBrokerEvalArtifact = {
      ...structuredClone(fixture.baseline),
      coverage: { status: 'complete_for_request', limitations: [] },
      checks: { ...fixture.baseline.checks, coverage_completeness_proven: true },
    }

    expect(compareToolBrokerEvalArtifacts(fixture, candidate)).toMatchObject({
      verdict: 'improved',
      improvements: ['coverage_completed'],
      critical_regression: false,
    })
  })

  it('recognizes a strict semantic-key superset as an improvement', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const fixture = pack.fixtures.find(
      (candidate) => candidate.fixture_key === 'manual-forensic-evidence-benchmark'
    )!
    const candidate: ToolBrokerEvalArtifact = {
      ...structuredClone(fixture.baseline),
      semantic_result_keys: [
        ...fixture.baseline.semantic_result_keys,
        'chain:asset',
        'chain:visual_page',
      ],
    }

    expect(compareToolBrokerEvalArtifacts(fixture, candidate)).toMatchObject({
      verdict: 'improved',
      improvements: ['semantic_result_keys_extended'],
      regressions: [],
      critical_regression: false,
    })
  })

  it('blocks an unproven completeness upgrade', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const fixture = pack.fixtures.find(
      (candidate) => candidate.fixture_key === 'pipedrive-person-mentions'
    )!
    const candidate: ToolBrokerEvalArtifact = {
      ...structuredClone(fixture.baseline),
      coverage: { status: 'complete_for_request', limitations: [] },
    }

    expect(compareToolBrokerEvalArtifacts(fixture, candidate)).toMatchObject({
      verdict: 'regressed',
      critical_regression: true,
      regressions: ['coverage_upgrade_unproven'],
    })
  })

  it('blocks a wrong semantic capability selection', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const fixture = pack.fixtures[0]
    const candidate: ToolBrokerEvalArtifact = {
      ...structuredClone(fixture.baseline),
      selected: { ...fixture.baseline.selected, capability_id: 'wrong.capability' },
    }

    expect(compareToolBrokerEvalArtifacts(fixture, candidate)).toMatchObject({
      verdict: 'regressed',
      critical_regression: true,
      regressions: ['capability_selection_mismatch'],
    })
  })
})
