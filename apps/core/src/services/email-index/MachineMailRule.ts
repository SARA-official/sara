import type { IndexVerdict } from './EmailIndexClassifier'

/** A judged kind counts as certain from here on. Noise and payments use the same threshold. */
export const CERTAIN_KIND = 0.6

export type MachineMailReason = 'bulk_band' | 'automatic_without_human_message'
type MachineMailVerdict = { admission: 'noise'; reason: MachineMailReason; stage: 1 }
type MachineMailJudgment = Pick<IndexVerdict, 'kind' | 'confidence' | 'model'>

/** Signs of a machine sender. They do not say that the mail went to many recipients. */
export function machineMailReason(mail: { bulkBand: boolean; automatic: boolean }): MachineMailReason | null {
  return mail.bulkBand ? 'bulk_band' : mail.automatic ? 'automatic_without_human_message' : null
}

const machineNoise = (reason: MachineMailReason): MachineMailVerdict => ({ admission: 'noise', reason, stage: 1 })

/** Only a real distribution list is noise without a judgment. So is machine mail that may not be judged:
 * spam folder, rejection, drop, quarantine, or older than the processing window. */
export function decideMachineMailWithoutJudgment(
  reason: MachineMailReason | null, mail: { distributionList?: boolean; judgmentAllowed?: boolean },
): MachineMailVerdict | null {
  return reason && (mail.distributionList || !mail.judgmentAllowed) ? machineNoise(reason) : null
}

export function isCertainPayment(judgment: Pick<IndexVerdict, 'kind' | 'confidence'>): boolean {
  return judgment.kind === 'payment_or_invoice' && judgment.confidence >= CERTAIN_KIND
}

type MachineMailStages = { machineReason: MachineMailReason | null; decision: unknown; facts: object }

/** Machine mail is admitted as a payment or not at all. Any other answer keeps the verdict it had before the
 * question. The answer stays in the stage facts, so no other reader takes it for a judged mail of a person. */
export function applyMachineMailJudgment<T extends MachineMailStages, J extends MachineMailJudgment>(
  stages: T, judgment: J | null,
) {
  if (!judgment || stages.decision || !stages.machineReason || isCertainPayment(judgment)) return { stages, judgment }
  const { kind, confidence, model } = judgment
  return {
    stages: {
      ...stages, decision: machineNoise(stages.machineReason),
      facts: { ...stages.facts, machine_judgment: { kind, confidence, model } },
    },
    judgment: null,
  }
}

/** A recalculation never opens the question for machine mail that already has a verdict without one. */
export function keepSettledMachineMail<T extends MachineMailStages>(
  stages: T, prior: { admission: string | null; judgment: unknown } | undefined,
) {
  return stages.decision || !stages.machineReason || !prior?.admission || prior.judgment
    ? stages : { ...stages, decision: machineNoise(stages.machineReason) }
}
