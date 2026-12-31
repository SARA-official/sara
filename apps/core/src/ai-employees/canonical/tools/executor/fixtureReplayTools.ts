import { resultPayloadString } from './errors'
import {
  isTrustedCanonicalAgentFixtureReplayContext,
  type CanonicalAgentExecutorContext,
} from './shared'

export const CANONICAL_AGENT_FIXTURE_REPLAY_RESULT_SCHEMA =
  'sara.canonical-agent.fixture-replay-result.v1' as const

/**
 * This handler is intentionally first in the Canonical-agent executor chain. It is
 * reachable only when trusted in-process code supplies `fixtureReplay`; model
 * payload schemas and HTTP inputs cannot construct that context. The normal
 * executor still validates the requested native tool before this returns.
 */
export async function executeCanonicalAgentFixtureReplayTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const replay = ctx.input.fixtureReplay
  if (!replay) return null

  if (
    !isTrustedCanonicalAgentFixtureReplayContext(replay) ||
    replay.schema !== 'sara.canonical-agent.fixture-replay.v1' ||
    replay.network_access !== 'forbidden' ||
    replay.persistence !== 'forbidden'
  ) {
    throw new Error('Invalid Canonical-agent fixture replay execution context.')
  }
  if (replay.tool_name !== ctx.input.toolName) {
    throw new Error(
      'Fixture replay tool identity does not match the dispatched Canonical-agent tool.'
    )
  }
  if (!/^[a-f0-9]{64}$/.test(replay.fixture_hash)) {
    throw new Error('Fixture replay is missing a valid immutable fixture hash.')
  }
  if (!/^[a-f0-9]{64}$/.test(replay.deterministic_input_hash)) {
    throw new Error('Fixture replay is missing a valid deterministic input hash.')
  }

  return resultPayloadString({
    schema: CANONICAL_AGENT_FIXTURE_REPLAY_RESULT_SCHEMA,
    fixture_key: replay.fixture_key,
    fixture_version: replay.fixture_version,
    fixture_hash: replay.fixture_hash,
    deterministic_input_hash: replay.deterministic_input_hash,
    tool_name: replay.tool_name,
    observation: replay.observation,
  })
}
