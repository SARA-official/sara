import { createHash } from 'crypto'
import type { CanonicalAgentExecutorInput, Db } from './shared'

/**
 * Content proofs for the agent's own writes to task subtasks and results.
 *
 * Neither table records who last changed its text, and the human edit paths (`updateSubtask`,
 * `updateResult`) write no revisions. A timestamp cannot prove authorship — a later agent status
 * touch would "explain" an earlier human text edit — so each agent write records the hash of the
 * row's human-readable content before and after it, in the step's own tool result. The task
 * content rule (`sources/taskHumanAuthors.ts`) then walks those proofs: every write must start
 * from the content the previous proven write left, and the row must still hold what the last one
 * wrote. A gap or a mismatch means someone else changed the text.
 */

export type ContentProofTable = 'task_subtask' | 'task_result'

export interface ContentProof {
  table: ContentProofTable
  id: string
  before: string | null
  after: string | null
}

const PROOF_TABLE_BY_TOOL: Readonly<Record<string, ContentProofTable>> = {
  task_subtask_create: 'task_subtask',
  task_subtask_update: 'task_subtask',
  task_subtask_complete: 'task_subtask',
  task_result_create: 'task_result',
  task_result_update: 'task_result',
  task_result_finalize: 'task_result',
  evidence_report_create: 'task_result',
}

export const CONTENT_PROOF_TOOLS: readonly string[] = Object.keys(PROOF_TABLE_BY_TOOL)

const CONTENT_FIELDS: Readonly<Record<ContentProofTable, readonly string[]>> = {
  task_subtask: ['title', 'blocked_reason'],
  task_result: ['title', 'content', 'content_json'],
}

const PROOF_KEY = '_content_proof'
const PROOF_LINE = /\n\[content_proof (\{[^\n]*\})\]\s*$/

function stableStringify(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

/** The hash of a row's human-readable content (text fields only; status is not content). */
export function contentHash(table: ContentProofTable, row: Record<string, unknown>): string {
  const content = CONTENT_FIELDS[table].map((field) => {
    const value = row[field]
    if (typeof value === 'string') {
      try {
        return field === 'content_json' ? JSON.parse(value) : value
      } catch {
        return value
      }
    }
    return value ?? null
  })
  return createHash('sha256').update(stableStringify(content)).digest('hex')
}

const recordedProofs = new WeakMap<object, ContentProof>()

/**
 * Records the exact content transition observed by the writer inside its own transaction.
 *
 * This must be called from the transaction that performs the write, using the locked pre-write
 * row and the row returned by INSERT/UPDATE. A post-commit reread is not proof: a concurrent human
 * edit in that gap would otherwise be certified as the agent's content.
 */
export function recordContentProof(input: CanonicalAgentExecutorInput, proof: ContentProof): void {
  recordedProofs.set(input as object, proof)
}

function isErrorResult(result: string): boolean {
  try {
    const parsed = JSON.parse(result)
    return Boolean(parsed && typeof parsed === 'object' && 'error_code' in parsed)
  } catch {
    return false
  }
}

/**
 * Runs an agent writer and records the proof of the content it left. A write whose row cannot be
 * read back gets no proof, which the content rule treats as unproven (foreign).
 */
export async function withContentProof(
  input: CanonicalAgentExecutorInput,
  _db: Db,
  run: () => Promise<string | null>
): Promise<string | null> {
  const table = PROOF_TABLE_BY_TOOL[input.toolName]
  if (!table) return run()
  recordedProofs.delete(input as object)
  try {
    const result = await run()
    if (result === null || isErrorResult(result)) return result
    const proof = recordedProofs.get(input as object)
    if (!proof || proof.table !== table) return result
    return attachContentProof(result, proof)
  } finally {
    recordedProofs.delete(input as object)
  }
}

export function attachContentProof(result: string, proof: ContentProof): string {
  try {
    const parsed = JSON.parse(result)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify({ ...parsed, [PROOF_KEY]: proof }, null, 2)
    }
  } catch {
    // Plain-text tool result: the proof goes on its own last line.
  }
  return `${result}\n[content_proof ${JSON.stringify(proof)}]`
}

/** Reads the proof a writer step recorded in its tool result, if any. */
export function readContentProof(toolResult: string | null | undefined): ContentProof | null {
  if (!toolResult) return null
  let candidate: unknown = null
  try {
    const parsed = JSON.parse(toolResult)
    candidate = parsed && typeof parsed === 'object' ? (parsed as any)[PROOF_KEY] : null
  } catch {
    const line = toolResult.match(PROOF_LINE)?.[1]
    if (line) {
      try {
        candidate = JSON.parse(line)
      } catch {
        candidate = null
      }
    }
  }
  if (!candidate || typeof candidate !== 'object') return null
  const proof = candidate as Record<string, unknown>
  if (
    (proof.table !== 'task_subtask' && proof.table !== 'task_result') ||
    typeof proof.id !== 'string' ||
    typeof proof.after !== 'string'
  ) {
    return null
  }
  return {
    table: proof.table,
    id: proof.id,
    before: typeof proof.before === 'string' ? proof.before : null,
    after: proof.after,
  }
}
