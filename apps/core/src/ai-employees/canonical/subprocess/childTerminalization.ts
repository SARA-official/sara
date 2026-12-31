import { createHash } from 'node:crypto'
import Ajv from 'ajv'
import type { Kysely, Transaction } from 'kysely'
import { z } from 'zod'

import { getDatabase, type Database } from '../../../config/database'
import {
  SubprocessResultConflictError,
  SubprocessResultPersistenceService,
  type CommitSubprocessTerminalResultOutcome,
  type CommitSubprocessTerminalResultTransactionOutcome,
} from './resultPersistence'
import type { CanonicalAgentSubprocessDispatchRow } from '../sources/research/context'
import type { SubprocessTerminalStatus } from './state'
import {
  subprocessArtifactRefSchema,
  subprocessCreatedRefSchema,
  subprocessEvidenceRefSchema,
  subprocessNextActionRefSchema,
  subprocessUnresolvedRefSchema,
  type ExpectedOutputContractValidator,
} from './result'
import { subprocessResultJsonSchema } from './boundedJson'

type Db = ReturnType<typeof getDatabase>
type ChildTerminalStatus = SubprocessTerminalStatus

/** The model supplies only content and refs; identity and terminal authority stay server-owned. */
export const RESEARCH_RESULT_SUBMIT_TOOL_NAME = 'research_result_submit' as const

/** One envelope contract shared by native tool arguments and the text-only fallback. */
export const researchChildStructuredCompletionSchema = z
  .object({
    result_json: subprocessResultJsonSchema,
    evidence_refs: z.array(subprocessEvidenceRefSchema).max(256),
    artifact_refs: z.array(subprocessArtifactRefSchema).max(256),
    created_refs: z.array(subprocessCreatedRefSchema).max(256),
    unresolved: z.array(subprocessUnresolvedRefSchema).max(256),
    next_actions: z.array(subprocessNextActionRefSchema).max(256),
  })
  .strict()

export type ResearchChildStructuredCompletion = z.infer<
  typeof researchChildStructuredCompletionSchema
>

export function validateResearchChildStructuredCompletion(input: unknown) {
  return researchChildStructuredCompletionSchema.safeParse(input)
}

const MAX_RESEARCH_CHILD_COMPLETION_PREFIX_CHARS = 256

/** Return the end of one balanced JSON object, leaving syntax validation to JSON.parse. */
function findJsonObjectEnd(content: string, start: number): number | null {
  const expectedClosers: string[] = []
  let inString = false
  let escaped = false

  for (let index = start; index < content.length; index += 1) {
    const character = content[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }

    if (character === '"') {
      inString = true
      continue
    }
    if (character === '{') expectedClosers.push('}')
    else if (character === '[') expectedClosers.push(']')
    else if (character === '}' || character === ']') {
      if (expectedClosers.pop() !== character) return null
      if (expectedClosers.length === 0) return index + 1
    }
  }

  return null
}

/**
 * Accept either a direct JSON object or one bounded natural-language preface followed by that
 * object. Anything after the object, another JSON value in the preface, or JSON-like framing in
 * the preface is ambiguous and remains a failed structured completion.
 */
function extractResearchChildCompletionJson(content: string): string | null {
  const firstNonWhitespace = content.search(/\S/)
  if (firstNonWhitespace < 0) return null

  // Providers sometimes wrap the requested single object in one JSON code fence. Accept only
  // that framing (and the same bounded prose preface as below), never extra text or a second value.
  const fenceStart = content.indexOf('```', firstNonWhitespace)
  if (content[firstNonWhitespace] !== '{' && fenceStart >= 0) {
    const prefix = content.slice(firstNonWhitespace, fenceStart)
    if (
      prefix.length > MAX_RESEARCH_CHILD_COMPLETION_PREFIX_CHARS ||
      ['{', '}', '[', ']'].some((bracket) => prefix.includes(bracket)) ||
      (prefix.trim() !== '' && !/\p{L}/u.test(prefix))
    ) {
      return null
    }
    if (prefix.trim()) {
      try {
        JSON.parse(prefix.trim())
        return null
      } catch {
        // A short natural-language preface is allowed, not a preceding JSON value.
      }
    }
    const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t\r\n]*$/.exec(
      content.slice(fenceStart)
    )
    if (!fenced || fenced[1]?.trimStart()[0] !== '{') return null
    return extractResearchChildCompletionJson(fenced[1])
  }

  let start = firstNonWhitespace
  if (content[start] !== '{') {
    start = content.indexOf('{', firstNonWhitespace)
    if (start < 0) return null

    const prefix = content.slice(firstNonWhitespace, start)
    if (
      prefix.length > MAX_RESEARCH_CHILD_COMPLETION_PREFIX_CHARS ||
      prefix.includes('{') ||
      prefix.includes('}') ||
      prefix.includes('[') ||
      prefix.includes(']') ||
      !/\p{L}/u.test(prefix)
    ) {
      return null
    }
    try {
      // Do not reinterpret a preceding JSON scalar/array as harmless prose.
      JSON.parse(prefix.trim())
      return null
    } catch {
      // The preface is ordinary text rather than a standalone JSON value.
    }
  }

  const end = findJsonObjectEnd(content, start)
  if (end === null || content.slice(end).trim()) return null
  return content.slice(start, end)
}

/** A free-form answer never masquerades as a completed research result. */
export function parseResearchChildStructuredCompletion(
  content: string | null | undefined
): ResearchChildStructuredCompletion | null {
  if (!content) return null
  try {
    const envelope = extractResearchChildCompletionJson(content)
    if (!envelope) return null
    const raw: unknown = JSON.parse(envelope)
    if (!raw || typeof raw !== 'object' || !Object.hasOwn(raw, 'result_json')) return null
    const parsed = validateResearchChildStructuredCompletion(raw)
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

export function validateResearchChildExpectedOutput(
  input: Parameters<ExpectedOutputContractValidator['validate']>[0]
): ReturnType<ExpectedOutputContractValidator['validate']> {
  try {
    // The dispatch's declared JSON Schema is the authority. Unknown/unsupported constraints
    // fail closed rather than reporting a completed result without validating the contract.
    const validate = new Ajv({ allErrors: true, strict: true }).compile(input.expectedOutputSchema)
    const valid = validate(input.output)
    return {
      valid: Boolean(valid),
      issueRefs: valid
        ? []
        : (validate.errors ?? [])
            .slice(0, 16)
            .map((issue) => `${issue.instancePath || '/'}:${issue.keyword}`),
    }
  } catch {
    return { valid: false, issueRefs: ['expected_output_schema_unavailable'] }
  }
}

const expectedOutputValidator: ExpectedOutputContractValidator = {
  validate: validateResearchChildExpectedOutput,
}

export function researchChildRuntimeDeadline(input: {
  tenantId: string
  sessionId: string
  dispatch: CanonicalAgentSubprocessDispatchRow
}): null {
  if (
    input.dispatch.tenant_id !== input.tenantId ||
    input.dispatch.child_session_id !== input.sessionId
  ) {
    throw new SubprocessResultConflictError('research child is not bound to this tenant/session')
  }
  // CoreEngine already checked this immutable dispatch timestamp at spawn admission.
  // Research execution has no implicit total deadline after that admission.
  return null
}

/** One stable result identity per dispatch, regardless of which terminal condition wins. */
export function researchChildTerminalResultId(dispatchId: string): string {
  const hash = createHash('sha256').update(`research-child-result:${dispatchId}`).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

type ChildResultDb = Kysely<Database> | Transaction<Database>

async function commitResearchChildTerminalResultWith(
  input: {
    tenantId: string
    sessionId: string
    dispatch: CanonicalAgentSubprocessDispatchRow
    terminalStatus: ChildTerminalStatus
    resultJson: unknown
    evidenceRefs?: ResearchChildStructuredCompletion['evidence_refs']
    artifactRefs?: ResearchChildStructuredCompletion['artifact_refs']
    createdRefs?: ResearchChildStructuredCompletion['created_refs']
    unresolved?: ResearchChildStructuredCompletion['unresolved']
    nextActions?: ResearchChildStructuredCompletion['next_actions']
  },
  readDb: ChildResultDb,
  commit: (
    candidate: Record<string, unknown>
  ) => Promise<
    CommitSubprocessTerminalResultOutcome | CommitSubprocessTerminalResultTransactionOutcome
  >
): Promise<{ terminalStatus: string; resultId: string }> {
  const dispatch = input.dispatch
  researchChildRuntimeDeadline(input)

  const loadWinner = () =>
    readDb
      .selectFrom('agent_subprocess_result')
      .select(['id', 'terminal_status'])
      .where('tenant_id', '=', input.tenantId)
      .where('subprocess_id', '=', dispatch.id)
      .executeTakeFirst()

  const existing = await loadWinner()
  if (existing) return { terminalStatus: existing.terminal_status, resultId: existing.id }
  if (input.terminalStatus === 'cancelled') {
    throw new SubprocessResultConflictError('cancelled terminal winner is unavailable')
  }

  const candidate = {
    id: researchChildTerminalResultId(dispatch.id),
    tenant_id: input.tenantId,
    subprocess_id: dispatch.id,
    terminal_status: input.terminalStatus,
    result_json: input.resultJson,
    evidence_refs: input.evidenceRefs ?? [],
    artifact_refs: input.artifactRefs ?? [],
    created_refs: input.createdRefs ?? [],
    unresolved: input.unresolved ?? [],
    next_actions: input.nextActions ?? [],
  }

  try {
    const committed = await commit(candidate)
    if (committed.status === 'late_after_cancellation') {
      if ('cancelled' in committed) {
        return {
          terminalStatus: committed.cancelled.terminal_status,
          resultId: committed.cancelled.id,
        }
      }
      const winner = await loadWinner()
      if (!winner) throw new SubprocessResultConflictError('cancelled winner is unavailable')
      return { terminalStatus: winner.terminal_status, resultId: winner.id }
    }
    return {
      terminalStatus: committed.delivery.result.terminalStatus,
      resultId: committed.delivery.result.id,
    }
  } catch (error) {
    // Both entry points share the same stable candidate and winner recovery. A losing terminal
    // writer must not spend another provider call or publish a second result.
    if (!(error instanceof SubprocessResultConflictError)) throw error
    const winner = await loadWinner()
    if (!winner) throw error
    return { terminalStatus: winner.terminal_status, resultId: winner.id }
  }
}

/**
 * Commit through the canonical subprocess-result owner. The caller delivers its pending outbox
 * through the existing result-delivery service; a late child cannot replace a terminal winner.
 */
export async function commitResearchChildTerminalResult(input: {
  db: Db
  tenantId: string
  sessionId: string
  dispatch: CanonicalAgentSubprocessDispatchRow
  terminalStatus: ChildTerminalStatus
  resultJson: unknown
  evidenceRefs?: ResearchChildStructuredCompletion['evidence_refs']
  artifactRefs?: ResearchChildStructuredCompletion['artifact_refs']
  createdRefs?: ResearchChildStructuredCompletion['created_refs']
  unresolved?: ResearchChildStructuredCompletion['unresolved']
  nextActions?: ResearchChildStructuredCompletion['next_actions']
}): Promise<{ terminalStatus: string; resultId: string }> {
  const { db, ...commitInput } = input
  const service = new SubprocessResultPersistenceService(db, expectedOutputValidator)
  return commitResearchChildTerminalResultWith(commitInput, db, (candidate) =>
    service.commitTerminalResult({
      tenantId: input.tenantId,
      subprocessId: input.dispatch.id,
      candidate,
    })
  )
}

/**
 * Transaction-scoped variant for a child WorkPlanner handoff. It uses the same expected-output
 * validator and immutable winner logic as the public terminalizer, but leaves commit ownership to
 * the caller so the exact child dependency wait can be retired in that same transaction.
 */
export async function commitResearchChildTerminalResultInTransaction(input: {
  db: Db
  trx: Transaction<Database>
  tenantId: string
  sessionId: string
  dispatch: CanonicalAgentSubprocessDispatchRow
  terminalStatus: ChildTerminalStatus
  resultJson: unknown
  evidenceRefs?: ResearchChildStructuredCompletion['evidence_refs']
  artifactRefs?: ResearchChildStructuredCompletion['artifact_refs']
  createdRefs?: ResearchChildStructuredCompletion['created_refs']
  unresolved?: ResearchChildStructuredCompletion['unresolved']
  nextActions?: ResearchChildStructuredCompletion['next_actions']
}): Promise<{ terminalStatus: string; resultId: string }> {
  const { db, trx, ...commitInput } = input
  const service = new SubprocessResultPersistenceService(db, expectedOutputValidator)
  return commitResearchChildTerminalResultWith(commitInput, trx, (candidate) =>
    service.commitTerminalResultInTransaction(trx, {
      tenantId: input.tenantId,
      subprocessId: input.dispatch.id,
      candidate,
    })
  )
}
