import {
  renderVariantBMinimalMainPrompt,
  VARIANT_B_HARD_SYSTEM_RULES,
  type VariantBMinimalPromptAttachment,
} from './minimalPrompt'
import {
  executeVariantBOnDemandRead,
  type VariantBOnDemandRequest,
  type VariantBOnDemandResult,
  type VariantBReadPrincipal,
  type VariantBSnapshot,
} from './onDemandRead'
import { getVariantBPrewarmSnapshot } from './prewarm'

export interface VariantBTurnContextCardInput {
  taskInstruction: string
  attachments?: readonly VariantBMinimalPromptAttachment[]
  turnId?: string | null
  threadId?: string | null
  userMessage?: string | null
  turnState?: string | null
  control?: string | null
  tools: readonly { name: string; description?: string | null; purpose?: string | null }[]
  hardSystemRules?: readonly string[]
}

/**
 * Real prompt wiring for Variant B: the turn-context card that replaces the injected memory and
 * question-package carrier. The static canonical system prompt keeps its hard rules, tool catalog
 * and S18/Jev/Receipts contract; this card carries task, attachment, turn state, control, the
 * complete tool catalog and the hard system rules, and no knowledge body.
 */
export function renderVariantBTurnContextCard(input: VariantBTurnContextCardInput): { text: string; toolNames: string[] } {
  return renderVariantBMinimalMainPrompt({
    task: {
      instruction: input.taskInstruction,
      attachments: input.attachments ?? [],
    },
    turn: {
      turn_id: input.turnId ?? null,
      thread_id: input.threadId ?? null,
      user_message: input.userMessage ?? null,
      state: input.turnState ?? null,
      control: input.control ?? null,
    },
    tools: input.tools.map(tool => ({
      name: tool.name,
      purpose: tool.purpose ?? tool.description ?? '',
    })),
    hardSystemRules: input.hardSystemRules ?? VARIANT_B_HARD_SYSTEM_RULES,
  })
}

/**
 * ToolBroker gate for a Variant B knowledge read. While prewarm is preparing, the tool returns an
 * explicit preparing page with retry and no records. A missing, stale, evicted or failed snapshot
 * is explicit too; it is never rendered as an empty successful read. Once the snapshot is ready
 * the canonical full-access reader serves the records with all existing barriers.
 */
export function readVariantBOnDemandForTool(input: {
  key: string
  principal: VariantBReadPrincipal
  request: VariantBOnDemandRequest
}): VariantBOnDemandResult {
  const snapshot: VariantBSnapshot = getVariantBPrewarmSnapshot(input.key) ?? {
    state: 'evicted',
    error: {
      code: 'VARIANT_B_PREWARM_EVICTED',
      message: 'No prepared snapshot is available for this turn; this is not an empty result.',
      visible: true,
    },
  }
  return executeVariantBOnDemandRead({
    principal: input.principal,
    request: input.request,
    snapshot,
  })
}

/** True when the Variant B gate may answer before the canonical reader runs. */
export function variantBOnDemandGateApplies(result: VariantBOnDemandResult): boolean {
  return result.status !== 'ready'
}
