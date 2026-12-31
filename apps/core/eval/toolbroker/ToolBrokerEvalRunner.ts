import {
  compareToolBrokerEvalArtifacts,
  type ToolBrokerArtifactDiff,
} from '../../src/toolbroker/rollout/ToolBrokerEvalHarness'
import { hashToolBrokerBaselineFixture, loadToolBrokerBaselinePack } from '../../src/toolbroker/rollout/BaselineReplayRegistry'
import {
  toolBrokerEvalArtifactSchema,
  type ToolBrokerBaselineFixture,
  type ToolBrokerEvalArtifact,
} from '../../src/toolbroker/rollout/types'

export interface ToolBrokerReplayExecutionContext {
  execution_role: 'fixture'
  network_access: 'forbidden'
  persistence: 'forbidden'
  fixture_hash: string
  deterministic_input_hash: string
  pack_hash: string
}

export type ToolBrokerReplayExecutor = (
  fixture: ToolBrokerBaselineFixture,
  context: ToolBrokerReplayExecutionContext
) => Promise<ToolBrokerEvalArtifact>

export interface ToolBrokerReplayCaseResult {
  fixture_key: string
  fixture_version: string
  capability_id: string
  capability_version: string
  candidate: ToolBrokerEvalArtifact
  diff: ToolBrokerArtifactDiff
}

export interface ToolBrokerReplaySummary {
  pack_key: string
  pack_version: string
  pack_hash: string
  total: number
  passed: number
  critical_regressions: number
  results: ToolBrokerReplayCaseResult[]
}

/**
 * Executes immutable fixtures through an explicitly supplied fixture executor.
 * There is deliberately no candidate-or-baseline fallback: a replay must run
 * mechanics rather than compare a fixture object with itself.
 */
export async function runToolBrokerReplayPack(input: {
  execute: ToolBrokerReplayExecutor
  fixtureKeys?: string[]
  packPath?: string
  lockPath?: string | null
}): Promise<ToolBrokerReplaySummary> {
  const { pack, content_hash: packHash } = await loadToolBrokerBaselinePack(
    input.packPath,
    input.lockPath
  )
  const selected = input.fixtureKeys?.length
    ? pack.fixtures.filter((fixture) => input.fixtureKeys!.includes(fixture.fixture_key))
    : pack.fixtures
  if (selected.length === 0) throw new Error('No Tool Broker replay fixtures were selected.')

  const results: ToolBrokerReplayCaseResult[] = []
  for (const fixture of selected) {
    const candidate = toolBrokerEvalArtifactSchema.parse(
      await input.execute(structuredClone(fixture), {
        execution_role: 'fixture',
        network_access: 'forbidden',
        persistence: 'forbidden',
        fixture_hash: hashToolBrokerBaselineFixture(fixture),
        deterministic_input_hash: fixture.replay_snapshot.deterministic_inputs[0].input_hash,
        pack_hash: packHash,
      })
    )
    results.push({
      fixture_key: fixture.fixture_key,
      fixture_version: fixture.fixture_version,
      capability_id: fixture.capability_id,
      capability_version: fixture.capability_version,
      candidate,
      diff: compareToolBrokerEvalArtifacts(fixture, candidate),
    })
  }

  return {
    pack_key: pack.pack_key,
    pack_version: pack.pack_version,
    pack_hash: packHash,
    total: results.length,
    passed: results.filter((result) => result.diff.verdict !== 'regressed').length,
    critical_regressions: results.filter((result) => result.diff.critical_regression).length,
    results,
  }
}
