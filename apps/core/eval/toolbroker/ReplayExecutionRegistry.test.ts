import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { loadToolBrokerBaselinePack } from '../../src/toolbroker/rollout/BaselineReplayRegistry'
import {
  CURRENT_CANONICAL_AGENT_REPLAY_EXECUTION_PACK_SELECTION,
  DEFAULT_TOOL_BROKER_REPLAY_EXECUTION_LOCK_PATH,
  TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS,
  TOOL_BROKER_REPLAY_EXECUTION_V1_LOCK_PATH,
  TOOL_BROKER_REPLAY_EXECUTION_V1_PACK_PATH,
  TOOL_BROKER_REPLAY_EXECUTION_V2_LOCK_PATH,
  assertRedactedReplayExecutionPack,
  findReplayExecutionFixture,
  hashToolBrokerReplayExecutionPack,
  loadCurrentCanonicalAgentReplayExecutionPack,
  loadToolBrokerReplayExecutionPack,
} from './ReplayExecutionRegistry'
import type { ToolBrokerReplayExecutionPack } from '../../src/toolbroker/rollout/types'

describe('Tool Broker replay execution registry', () => {
  it('keeps the immutable v1 execution pack and lock byte-identical', async () => {
    const [packBytes, lockBytes] = await Promise.all([
      readFile(TOOL_BROKER_REPLAY_EXECUTION_V1_PACK_PATH),
      readFile(TOOL_BROKER_REPLAY_EXECUTION_V1_LOCK_PATH),
    ])

    expect(createHash('sha256').update(packBytes).digest('hex')).toBe(
      '02e4268a63108a0cbb383a59b0ed19e811cd5581a9c6e840e3a7c7cee95dcce6'
    )
    expect(createHash('sha256').update(lockBytes).digest('hex')).toBe(
      '5cb85a568348526e26c6f1fd5b747c35f78e3790fe40c094083ad444b64109de'
    )
  })

  it('loads exactly one independently locked execution fixture for every M0 baseline', async () => {
    const [{ pack: baseline }, execution] = await Promise.all([
      loadToolBrokerBaselinePack(),
      loadToolBrokerReplayExecutionPack(),
    ])

    expect(execution.pack.fixtures).toHaveLength(baseline.fixtures.length)
    expect(execution.content_hash).toBe(hashToolBrokerReplayExecutionPack(execution.pack))
    expect(Object.isFrozen(execution.pack)).toBe(true)
    expect(
      baseline.fixtures.every((fixture) =>
        Boolean(
          findReplayExecutionFixture(execution.pack, fixture.fixture_key, fixture.fixture_version)
        )
      )
    ).toBe(true)
  })

  it('selects the locked v2 pack explicitly for the current Canonical-agent surface', async () => {
    const [historical, current, v2LockBytes] = await Promise.all([
      loadToolBrokerReplayExecutionPack({
        selection: TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS.historicalV1,
      }),
      loadCurrentCanonicalAgentReplayExecutionPack(),
      readFile(TOOL_BROKER_REPLAY_EXECUTION_V2_LOCK_PATH, 'utf8'),
    ])
    const v2Lock = JSON.parse(v2LockBytes) as { content_hash: string; pack_version: string }

    expect(CURRENT_CANONICAL_AGENT_REPLAY_EXECUTION_PACK_SELECTION).toBe(
      TOOL_BROKER_REPLAY_EXECUTION_PACK_SELECTIONS.currentCanonicalSurfaceV2
    )
    expect(historical.pack.pack_version).toBe('1.0.0')
    expect(current.pack.pack_version).toBe('2.0.0')
    expect(v2Lock).toMatchObject({
      pack_version: '2.0.0',
      content_hash: current.content_hash,
    })
    expect(
      current.pack.fixtures.map((fixture) => ({
        fixture_key: fixture.fixture_key,
        fixture_version: fixture.fixture_version,
        deterministic_input_hash: fixture.deterministic_input_hash,
        observation: fixture.observation,
      }))
    ).toEqual(
      historical.pack.fixtures.map((fixture) => ({
        fixture_key: fixture.fixture_key,
        fixture_version: fixture.fixture_version,
        deterministic_input_hash: fixture.deterministic_input_hash,
        observation: fixture.observation,
      }))
    )
  })

  it('locks native Research invocations with exact identity and historical domain semantics', async () => {
    const { pack } = await loadCurrentCanonicalAgentReplayExecutionPack()
    const opportunity = findReplayExecutionFixture(pack, 'missed-email-opportunity', '1.0.0')
    const forensicCase = findReplayExecutionFixture(
      pack,
      'manual-forensic-evidence-benchmark',
      '1.0.0'
    )

    expect(opportunity?.tool_name).toBe('opportunity_research')
    expect(opportunity?.tool_payload).toEqual({
      capability_id: 'opportunity.research',
      capability_version: '1.0.0',
      profile: 'missed_unanswered_inbound_requests',
      query_terms: ['project', 'request'],
      candidate_limit: 20,
      limit: 10,
    })
    expect(forensicCase?.tool_name).toBe('evidence_dossier_create')
    expect(forensicCase?.tool_payload).toEqual({
      capability_id: 'case.research',
      capability_version: '1.0.0',
      case_type: 'forensic_evidence',
      profile: 'forensic_evidence',
      goal: 'Build a fixture evidence dossier with exact source references.',
      start_refs: ['object_ref:fixture-source'],
      claims: [
        {
          claim_key: 'fixture.document.delivery',
          claim_type: 'transmission_state',
          predicate: 'sent',
          statement:
            'The fixture document was sent according to the available exact source references.',
          evidence_refs: ['object_ref:fixture-source'],
        },
      ],
      include_visual_verification: false,
      include_false_positives: true,
      budget_profile: 'forensic',
      result_mode: 'dossier',
    })
    expect(JSON.stringify(pack)).not.toContain('workspace.evidence-research')
  })

  it('rejects a replay fixture that uses a tool outside the locked baseline scope', async () => {
    const [{ pack: baseline }, { pack: execution }] = await Promise.all([
      loadToolBrokerBaselinePack(),
      loadToolBrokerReplayExecutionPack(),
    ])
    const invalid = structuredClone(execution) as ToolBrokerReplayExecutionPack
    invalid.fixtures[0].tool_name = 'web_search'
    const file = join(tmpdir(), `sara-toolbroker-execution-${crypto.randomUUID()}.json`)

    await writeFile(file, JSON.stringify(invalid), 'utf8')
    try {
      await expect(
        loadToolBrokerReplayExecutionPack({
          filePath: file,
          lockPath: null,
          baseline,
        })
      ).rejects.toThrow(/tool scope/)
    } finally {
      await rm(file, { force: true })
    }
  })

  it('rejects unredacted execution material', async () => {
    const { pack } = await loadToolBrokerReplayExecutionPack()
    const unsafe = structuredClone(pack) as ToolBrokerReplayExecutionPack
    unsafe.fixtures[0].tool_payload = { token: 'secret-value-that-must-not-be-stored' }

    expect(() => assertRedactedReplayExecutionPack(unsafe)).toThrow(/sensitive/i)
  })

  it('rejects changed execution content against its pinned lock', async () => {
    const { pack } = await loadToolBrokerReplayExecutionPack()
    const changed = structuredClone(pack) as ToolBrokerReplayExecutionPack
    changed.fixtures[0].tool_payload = {
      ...changed.fixtures[0].tool_payload,
      count: 4,
    }
    const packFile = join(tmpdir(), `sara-toolbroker-execution-pack-${crypto.randomUUID()}.json`)
    const lockFile = join(tmpdir(), `sara-toolbroker-execution-lock-${crypto.randomUUID()}.json`)

    await Promise.all([
      writeFile(packFile, JSON.stringify(changed), 'utf8'),
      readFile(DEFAULT_TOOL_BROKER_REPLAY_EXECUTION_LOCK_PATH).then((value) =>
        writeFile(lockFile, value)
      ),
    ])
    try {
      await expect(
        loadToolBrokerReplayExecutionPack({ filePath: packFile, lockPath: lockFile })
      ).rejects.toThrow(/lock/i)
    } finally {
      await Promise.all([rm(packFile, { force: true }), rm(lockFile, { force: true })])
    }
  })
})
