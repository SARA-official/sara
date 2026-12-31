import {
  TOOL_BROKER_WRITE_LIMITS,
  assertBoundedWriteJson,
  type ToolBrokerGovernedWriteResult,
  type ToolBrokerWriteActor,
} from '../../toolbroker/writes/contracts'
import {
  ToolBrokerWriteArtifactStore,
  type StoredToolBrokerWriteBundle,
  type ToolBrokerWriteArtifactRepository,
} from '../../toolbroker/writes/ToolBrokerWriteArtifactStore'
import {
  ToolBrokerWritePreconditionValidator,
  type ToolBrokerWritePreconditionValidatorPort,
} from '../../toolbroker/writes/ToolBrokerWritePreconditionValidator'
import { ToolBrokerWriteError } from '../../toolbroker/writes/errors'
import { universalConnectorService } from '../../services/uconnector/UniversalConnectorService'
import { TOOL_BROKER_WRITE_EXECUTION_TIMEOUT_MS } from '../../toolbroker/writes/ToolBrokerWriteProposalService'

export interface CoreEngineGovernedWritePort {
  execute(input: {
    tenantId: string
    proposalId: string
    commandId: string
    actionLogId: string
    expectedDecisionId: string | null
  }): Promise<ToolBrokerGovernedWriteResult>
}

class CoreEngineUconnectorGovernedWritePort implements CoreEngineGovernedWritePort {
  async execute(input: {
    tenantId: string
    proposalId: string
    commandId: string
    actionLogId: string
    expectedDecisionId: string | null
  }): Promise<ToolBrokerGovernedWriteResult> {
    return universalConnectorService.executeGovernedWriteCommand(
      input.tenantId,
      input.commandId,
      input.actionLogId,
      { proposalId: input.proposalId, expectedDecisionId: input.expectedDecisionId }
    )
  }
}

export interface CoreEngineControlledWriteClock {
  now(): Date
}

const systemClock: CoreEngineControlledWriteClock = { now: () => new Date() }

function ambiguousResult(): ToolBrokerGovernedWriteResult {
  return {
    outcome: 'ambiguous',
    external_ref: null,
    safe_result: {
      provider_outcome: 'unknown',
      automatic_retry_allowed: false,
    },
    safe_error: {
      code: 'WRITE_PROVIDER_OUTCOME_AMBIGUOUS',
      message: 'The provider outcome could not be established safely.',
    },
  }
}

export class CoreEngineControlledWriteExecutor {
  constructor(
    private readonly repository: ToolBrokerWriteArtifactRepository = new ToolBrokerWriteArtifactStore(),
    private readonly validator: ToolBrokerWritePreconditionValidatorPort = new ToolBrokerWritePreconditionValidator(),
    private readonly governedWritePort: CoreEngineGovernedWritePort = new CoreEngineUconnectorGovernedWritePort(),
    private readonly options: {
      executionEnabled: boolean
      clock?: CoreEngineControlledWriteClock
      executionTimeoutMs?: number
    } = { executionEnabled: false }
  ) {}

  async execute(input: {
    tenantId: string
    proposalId: string
    expectedProposalHash: string
    expectedCommandId: string
    executionActor: ToolBrokerWriteActor
    hatId: string
  }): Promise<StoredToolBrokerWriteBundle> {
    if (!this.options.executionEnabled) {
      throw new ToolBrokerWriteError(
        'WRITE_EXECUTION_DISABLED',
        'Controlled Tool Broker writes are not enabled for this runtime.'
      )
    }
    const now = (this.options.clock ?? systemClock).now()
    const initial = await this.repository.get(input.tenantId, input.proposalId)
    if (!initial) {
      throw new ToolBrokerWriteError('WRITE_PROPOSAL_NOT_FOUND', 'Write proposal not found.')
    }
    if (initial.proposal.proposal_hash !== input.expectedProposalHash) {
      throw new ToolBrokerWriteError(
        'WRITE_PROPOSAL_CHANGED',
        'The write proposal changed after it was confirmed.'
      )
    }
    if (!initial.command || initial.command.id !== input.expectedCommandId) {
      throw new ToolBrokerWriteError(
        'WRITE_COMMAND_CHANGED',
        'The confirmed write command no longer matches the execution request.'
      )
    }

    const revalidation = await this.validator.validate({
      tenantId: input.tenantId,
      bundle: initial,
      now,
    })
    if (!revalidation.valid) {
      const expired = revalidation.issues.some((issue) => issue.code === 'PROPOSAL_EXPIRED')
      const terminal = expired
        ? await this.repository.expire({
            tenantId: input.tenantId,
            proposalId: input.proposalId,
            now,
          })
        : await this.repository.markStale({
            tenantId: input.tenantId,
            proposalId: input.proposalId,
            issues: revalidation.issues,
            now,
          })
      throw new ToolBrokerWriteError(
        expired ? 'WRITE_PROPOSAL_EXPIRED' : 'WRITE_REVALIDATION_FAILED',
        expired
          ? 'The confirmed write proposal expired and was not executed.'
          : 'The confirmed write proposal is stale and was not executed.',
        {
          proposal_id: terminal.proposal.id,
          issues: revalidation.issues,
        }
      )
    }

    const claim = await this.repository.claim({
      tenantId: input.tenantId,
      proposalId: input.proposalId,
      executionActor: input.executionActor,
      hatId: input.hatId,
      now,
    })
    if (claim.kind === 'replay') return claim.bundle
    if (claim.kind === 'in_progress') {
      const recovered = await this.repository.recoverStaleExecution({
        tenantId: input.tenantId,
        proposalId: input.proposalId,
        now,
        executionTimeoutMs:
          this.options.executionTimeoutMs ?? TOOL_BROKER_WRITE_EXECUTION_TIMEOUT_MS,
      })
      if (recovered?.command?.status === 'ambiguous') return recovered
      throw new ToolBrokerWriteError(
        'WRITE_EXECUTION_IN_PROGRESS',
        'The controlled write command is already executing. Automatic replay is blocked.'
      )
    }
    if (claim.kind === 'terminal') {
      throw new ToolBrokerWriteError(
        'WRITE_EXECUTION_TERMINAL',
        `The controlled write command is terminal with status ${claim.bundle.command?.status}.`
      )
    }
    if (!claim.bundle.command) {
      throw new ToolBrokerWriteError(
        'WRITE_CONFIRMATION_REQUIRED',
        'No confirmed write command is available.'
      )
    }

    const finalRevalidation = await this.validator.validate({
      tenantId: input.tenantId,
      bundle: claim.bundle,
      now: (this.options.clock ?? systemClock).now(),
    })
    if (!finalRevalidation.valid) {
      const result: ToolBrokerGovernedWriteResult = {
        outcome: 'failed',
        external_ref: null,
        safe_result: {
          provider_dispatch_started: false,
          automatic_retry_allowed: false,
        },
        safe_error: {
          code: 'WRITE_REVALIDATION_FAILED',
          message: 'The claimed write failed final pre-dispatch revalidation.',
          issues: finalRevalidation.issues,
        },
      }
      await this.repository.finalize({
        tenantId: input.tenantId,
        proposalId: input.proposalId,
        actionLogId: claim.actionLogId,
        traceId: claim.traceId,
        result,
        now: (this.options.clock ?? systemClock).now(),
      })
      throw new ToolBrokerWriteError(
        'WRITE_REVALIDATION_FAILED',
        'The claimed write became stale before provider dispatch.',
        { issues: finalRevalidation.issues }
      )
    }

    const expectedDecisionId = claim.bundle.proposal.preconditions.expected_decision_id
    if (expectedDecisionId !== null && typeof expectedDecisionId !== 'string') {
      throw new ToolBrokerWriteError(
        'WRITE_REVALIDATION_FAILED',
        'The claimed write contains an invalid rollout decision reference.'
      )
    }

    let result: ToolBrokerGovernedWriteResult
    let preDispatchError: ToolBrokerWriteError | null = null
    try {
      result = await this.governedWritePort.execute({
        tenantId: input.tenantId,
        proposalId: input.proposalId,
        commandId: claim.bundle.command.id,
        actionLogId: claim.actionLogId,
        expectedDecisionId,
      })
      assertBoundedWriteJson({
        value: result.safe_result,
        field: 'write_result',
        maxBytes: TOOL_BROKER_WRITE_LIMITS.resultBytes,
      })
      if (result.safe_error) {
        assertBoundedWriteJson({
          value: result.safe_error,
          field: 'write_error',
          maxBytes: TOOL_BROKER_WRITE_LIMITS.preconditionsBytes,
        })
      }
    } catch (error) {
      if (
        error instanceof ToolBrokerWriteError &&
        (error.code === 'WRITE_EXECUTION_DISABLED' ||
          error.code === 'WRITE_REVALIDATION_FAILED' ||
          error.code === 'WRITE_EXECUTION_STATE_INVALID')
      ) {
        preDispatchError = error
        result = {
          outcome: 'failed',
          external_ref: null,
          safe_result: {
            provider_dispatch_started: false,
            automatic_retry_allowed: false,
          },
          safe_error: {
            code: error.code,
            message: 'The controlled write was rejected before provider dispatch.',
          },
        }
      } else {
        result = ambiguousResult()
      }
    }
    const finalized = await this.repository.finalize({
      tenantId: input.tenantId,
      proposalId: input.proposalId,
      actionLogId: claim.actionLogId,
      traceId: claim.traceId,
      result,
      now: (this.options.clock ?? systemClock).now(),
    })
    if (preDispatchError) throw preDispatchError
    return finalized
  }
}
