import {
  CONTROLLED_WRITE_CANARY_SCHEMA,
  ControlledWriteCanaryError,
  type ControlledWriteCanaryInput,
  type ControlledWriteCanaryPlan,
  type ControlledWriteCanaryPort,
} from './ControlledWriteCanaryContracts'
import { assertControlledWriteCanaryInput } from './ControlledWriteCanaryEvidence'
import { executeControlledWriteCanary } from './ControlledWriteCanaryExecution'

export * from './ControlledWriteCanaryContracts'

const steps = [
  'create',
  'confirm_read',
  'retry_exact',
  'prepare_disable_probe',
  'disable',
  'prove_blocked',
  'restore',
  'compensate_delete',
  'verify_absent',
] as const

export class ControlledWriteCanaryDriver {
  constructor(private readonly port: ControlledWriteCanaryPort | null = null) {}

  plan(input: ControlledWriteCanaryInput): ControlledWriteCanaryPlan {
    assertControlledWriteCanaryInput(input)
    return {
      schema: CONTROLLED_WRITE_CANARY_SCHEMA,
      mode: 'plan',
      run_id: input.runId,
      provider_key: input.providerKey,
      resource_key: input.resourceKey,
      title: input.runId,
      starts_at: new Date(input.startsAt).toISOString(),
      ends_at: new Date(input.endsAt).toISOString(),
      allowed_record_class: 'standalone_agenda_event',
      steps,
      live_provider_mutation_executed: false,
    }
  }

  async run(input: ControlledWriteCanaryInput) {
    const plan = this.plan(input)
    if (!input.execute) return plan
    if (!this.port) {
      throw new ControlledWriteCanaryError(
        'CANARY_LIVE_PORT_REQUIRED',
        'Live canary execution requires the production controlled-write port.'
      )
    }
    return executeControlledWriteCanary(this.port, input, plan)
  }
}
