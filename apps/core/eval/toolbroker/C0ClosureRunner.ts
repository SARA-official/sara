import {
  evaluateC0ResearchObservations,
  type C0ResearchObservation,
  type C0ResearchScorecard,
} from './C0ResearchEvaluationService'
import {
  hashC0ResearchFixturePack,
  loadC0ResearchFixturePack,
  type C0ResearchFixturePack,
} from './C0ResearchFixtureRegistry'
import {
  assertPassingC0OperationalEvidence,
  type C0OperationalEvidence,
} from './C0OperationalEvidence'
import {
  assertC0PromotionBuildMetadata,
  type ToolBrokerC0PromotionRunOutput,
  type ToolBrokerC0PromotionRunner,
} from './ToolBrokerC0PromotionRunner'
import type { C0ClosureBuildProof } from '../../src/toolbroker/rollout/C0ClosureBuildVerifier'

export interface C0ClosureObservationSource {
  collectOpportunity(): Promise<C0ResearchObservation[]>
  collectCaseResearch(): Promise<C0ResearchObservation[]>
  collectHarness(): Promise<{
    observations: C0ResearchObservation[]
    operational_evidence: C0OperationalEvidence
  }>
}

export interface C0ClosureRunInput {
  tenantId: string
  idempotencyKey: string
  capabilitySnapshotId?: string | null
  modelId?: string | null
}

export interface C0ClosureRunOutput {
  scorecard: C0ResearchScorecard
  operational_evidence: C0OperationalEvidence
  promotion: ToolBrokerC0PromotionRunOutput
  build_proof: {
    before: C0ClosureBuildProof
    after: C0ClosureBuildProof
  }
}

function assertLoadedPack(value: { pack: C0ResearchFixturePack; content_hash: string }): void {
  if (hashC0ResearchFixturePack(value.pack) !== value.content_hash) {
    throw new Error('The locked C0 research fixture pack failed hash verification.')
  }
}

function observationIdentity(value: { fixture_key: string; fixture_version: string }): string {
  return `${value.fixture_key}@${value.fixture_version}`
}

/**
 * Owns the one canonical C0 closure sequence. Collection is side-effect free
 * with respect to evaluation persistence; the promotion runner is called only
 * after the complete observation pack and operational evidence pass in memory.
 */
export class C0ClosureRunner {
  constructor(
    private readonly observations: C0ClosureObservationSource,
    private readonly promotion: Pick<ToolBrokerC0PromotionRunner, 'run'>,
    private readonly loadPack: () => Promise<{
      pack: C0ResearchFixturePack
      content_hash: string
    }> = loadC0ResearchFixturePack,
    private readonly assertBuild: () => unknown = () => assertC0PromotionBuildMetadata(),
    private readonly verifyBuild: () => Promise<C0ClosureBuildProof> = async () => {
      throw new Error('C0 closure build verification is required.')
    }
  ) {}

  async run(input: C0ClosureRunInput): Promise<C0ClosureRunOutput> {
    if (!input.tenantId.trim()) throw new Error('tenantId is required.')
    if (!input.idempotencyKey.trim()) throw new Error('idempotencyKey is required.')

    this.assertBuild()
    const buildBefore = await this.verifyBuild()
    const initialPack = await this.loadPack()
    assertLoadedPack(initialPack)

    const opportunity = await this.observations.collectOpportunity()
    const caseResearch = await this.observations.collectCaseResearch()
    const harness = await this.observations.collectHarness()
    const buildAfter = await this.verifyBuild()
    if (buildAfter.identity_hash !== buildBefore.identity_hash) {
      throw new Error('Runtime build identity changed during C0 observation collection.')
    }
    const operationalEvidence = assertPassingC0OperationalEvidence(harness.operational_evidence)
    const combined = [...opportunity, ...caseResearch, ...harness.observations]
    const identities = combined.map(observationIdentity)
    if (new Set(identities).size !== identities.length) {
      throw new Error('The C0 closure observation pack contains duplicate fixture identities.')
    }

    const finalPack = await this.loadPack()
    assertLoadedPack(finalPack)
    if (finalPack.content_hash !== initialPack.content_hash) {
      throw new Error('C0 research fixture pack changed during closure evaluation.')
    }
    const { pack, content_hash: contentHash } = initialPack
    const expectedIdentities = new Set(pack.fixtures.map(observationIdentity))
    const unexpectedIdentities = identities.filter((identity) => !expectedIdentities.has(identity))
    if (unexpectedIdentities.length > 0 || identities.length !== expectedIdentities.size) {
      throw new Error(
        `C0 closure observation coverage does not exactly match the locked pack: ${unexpectedIdentities.join(', ') || 'missing observations'}`
      )
    }
    const scorecard = evaluateC0ResearchObservations({ pack, observations: combined })
    if (!scorecard.passed) {
      const failures = [
        ...scorecard.cases.filter((entry) => !entry.passed).map((entry) => entry.fixture_key),
        ...scorecard.gates.filter((entry) => !entry.passed).map((entry) => entry.gate_key),
      ]
      throw new Error(`C0 closure preflight failed: ${failures.join(', ')}`)
    }

    const promotion = await this.promotion.run({
      tenantId: input.tenantId,
      idempotencyKey: input.idempotencyKey,
      mode: 'shadow',
      observations: combined,
      operationalEvidence,
      capabilitySnapshotId: input.capabilitySnapshotId ?? null,
      modelId: input.modelId ?? null,
      createScorecards: true,
      expectedPackHash: contentHash,
    })
    if (promotion.pack_hash !== contentHash || !promotion.scorecard.passed) {
      throw new Error('C0 closure persistence returned a non-passing scorecard.')
    }
    if (
      promotion.capability_scorecards.length === 0 ||
      promotion.capability_scorecards.some((entry) => entry.status !== 'passed')
    ) {
      throw new Error('C0 closure persistence returned an incomplete capability scorecard.')
    }

    return {
      scorecard,
      operational_evidence: operationalEvidence,
      promotion,
      build_proof: { before: buildBefore, after: buildAfter },
    }
  }
}
