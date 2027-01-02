// The recovery writer reads stored step results after the live turn has ended. A source can be
// blocked, deleted or withdrawn in between, or be the very reason the turn ended. Admit each stored
// read through the same source gate as a live turn, and nothing that was built on a refused one.
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { ChatSdkReadEvidence } from '../../ai-employees/canonical/sdk/sdkHost'
import type { ReplacedEntry } from '../../ai-employees/canonical/runtime/knowledgePage'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { failureText } from '../../ai-employees/canonical/runtime/failureText'
import { TOOL_DIRECTORY_TEXTS } from '../../ai-employees/canonical/catalog/directoryTexts'
import { metadataMap } from '../../ai-employees/canonical/tools/metadata'
import type { StoppedChatStep } from './StoppedChatEvidence'

type Step = StoppedChatStep & { session_id?: string | null; started_at?: Date | string | null; completed_at?: Date | string | null; created_at?: Date | string | null }
type Scope = { tenantId: string; userId: string | null; threadId: string; runId: string
  /** Lets the turn's own deletions and withdrawals count as its own, like in the live turn. */
  turnId?: string | null }

export const WITHHELD_STEP = 'Withheld: a source changed or is no longer available. Say that this part is missing. Do not guess its content.'

/** Said after the action and its outcome. The words of a write may repeat a source read before it. */
export const WITHHELD_WRITE = 'Its details are withheld, because a source read before it changed or is no longer available.'

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const input = (step: StoppedChatStep) => step.normalized_input_json ?? step.input_json
const time = (value: Date | string | null | undefined) => value == null ? null : new Date(value).getTime()
const isRead = (step: Step) => (step.tool_key === 'workspace_read' || step.tool_key === 'code.run') &&
  step.result_status !== 'error'

/** `execute` names the operation it was meant to run. */
const operationOf = (step: StoppedChatStep) => step.tool_key === 'execute' ? String(object(input(step)).operation ?? '') : step.tool_key
const argumentsOf = (step: StoppedChatStep) => object(step.tool_key === 'execute' ? object(input(step)).arguments : input(step))
const isWrite = (step: StoppedChatStep) => operationOf(step) === 'data.change' ||
  (metadataMap as Record<string, { side_effects: boolean }>)[operationOf(step)]?.side_effects === true

function receiptOf(step: StoppedChatStep): Record<string, unknown> {
  const stored = object(step.result_json)
  const receipt = stored.tool_result ?? stored
  if (typeof receipt !== 'string') return object(receipt)
  try { return object(JSON.parse(receipt)) } catch { return {} }
}

// A receipt that only previews, prepares or asks is a success of the tool and no change.
const unchanged = new Set(['preview', 'prepared', 'executed_no_effect'])
/** It began, and the run ended before it returned anything. */
const unfinished = (step: StoppedChatStep) => step.status === 'running' && !Object.keys(object(step.result_json)).length
/** A turn that only began to look has nothing to tell. A write that began may have happened, so it does. */
export const onlyBeganReading = (steps: readonly StoppedChatStep[]) => steps.length > 0 && steps.every(step => unfinished(step) && !isWrite(step))
/** Said in place of the missing result, or a search that never ended reads like one that found nothing. */
const NO_RESULT = 'The run ended before this step returned anything. It says nothing about what exists: never tell it as nothing found.'

/** What became of a write, by its own receipt. Null when the step is no write, or nothing was meant to change yet. */
function outcomeOf(step: StoppedChatStep): 'done' | 'failed' | 'open' | null {
  if (!isWrite(step)) return null
  const { status, state, outcome, executed } = receiptOf(step)
  if ([status, outcome].some(value => value === 'unknown' || value === 'unconfirmed')) return 'open'
  if (step.result_status === 'error') return 'failed'
  if (step.status !== 'completed' || step.result_status !== 'success') return 'open'
  if ([status, state, outcome].some(value => unchanged.has(String(value)))) return null
  // Asking for approval executes nothing itself. The question did reach the user.
  if (step.tool_key === 'request_user_approval') return state === 'pending' ? 'done' : null
  return executed === false ? null : 'done'
}

const nameOf = (step: StoppedChatStep) => operationOf(step) === 'data.change' ? 'Create or change a record'
  : step.tool_key === 'code.run' ? 'A program'
  : (TOOL_DIRECTORY_TEXTS as Record<string, { en: string }>)[operationOf(step)]?.en ?? 'A step'

/** The action and what became of it, from the receipt. A tool message speaks to the model about arguments and handles,
 * and a code speaks to us, so a failure is told by its known meaning only. The stored step keeps both. */
function actionOf(step: StoppedChatStep): string {
  const outcome = outcomeOf(step)
  const code = object((step as { error_json?: unknown }).error_json).code ?? receiptOf(step).error_code
  return `${nameOf(step)}: ${outcome === 'done' ? 'carried out' : outcome === 'open' ? 'not confirmed whether it was carried out'
    : outcome === 'failed' || step.result_status === 'error' ? `failed${typeof code === 'string' ? `, ${reasonInWords(code)}` : ''}` : 'nothing changed yet'}.`
}

/** The step itself says it happened. Its input was written by the model and can quote what it had read. */
function receiptOnly<T extends Step>(step: T, why = isWrite(step) ? WITHHELD_WRITE : WITHHELD_STEP): T {
  return { ...told(step, isWrite(step) ? `${actionOf(step)} ${why}` : why), normalized_input_json: null }
}
const told = <T extends Step>(step: T, result: unknown): T => ({ ...step, tool_key: isWrite(step) || step.result_status === 'error' ? nameOf(step) : step.tool_key,
  id: null, tool_call_id: null, input_json: null, result_json: { tool_result: result } })

/** What the user can recognize in the arguments of a call. How it addressed a record is ours. */
function readableArguments(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(readableArguments).filter(item => item !== undefined)
  if (typeof value === 'string' && /^record_[a-z_]+_\d+$/.test(value)) return undefined
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/(?:^|_)(?:id|ids|ref|refs|handle|handles)$|^expected_/.test(key))
    .map(([key, item]) => [key, readableArguments(item)]))
}

/** A step that already lost its words was told by then. */
const inWordsOnce = <T extends Step>(step: T): T => step.id === null && step.input_json === null ? step : inWords(step)

/** Every write and every failed step in words: a raw receipt holds codes, handles and advice for the model. */
function inWords<T extends Step>(step: T): T {
  if (!isWrite(step) && step.result_status !== 'error') return unfinished(step) ? { ...step, result_json: { tool_result: NO_RESULT } } : step
  // A program that failed stores no sources, so nothing it had read can be checked any more.
  const { reads } = receiptOf(step), missing = step.tool_key === 'code.run' && Array.isArray(reads) && reads.length
  const outcome = actionOf(step) + (missing ? ' It had read something before that. Say that this part is missing.' : '')
  // The document itself is no news here, and it is long.
  const given = operationOf(step) === 'artifact_create' ? { title: argumentsOf(step).title } : argumentsOf(step)
  return { ...told(step, outcome), normalized_input_json: isWrite(step) ? readableArguments(given) : null }
}

/** Said in place of the words of a step that can quote what a saved entry said before this turn withdrew or corrected it. */
export const WITHHELD_WORDS = 'Its words are withheld, because this turn withdrew or corrected a saved entry. Do not repeat what the entry said.'

const endsEntry = (step: Step) => ['knowledge_retract', 'knowledge_correct'].includes(operationOf(step)) &&
  ['done', 'open'].includes(outcomeOf(step) ?? '')
const words = (value: unknown) => [...new Set((JSON.stringify(value) ?? '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])]

/** The title of a write, only where it cannot come from the entry: the user's own request says it word for word, and it
 * shares no word with what the entry said. Without a readable entry nothing can be compared, so it is left out. */
function titleBeside(step: Step, request: string, said: readonly string[]): string {
  const { title } = argumentsOf(step)
  if (typeof title !== 'string' || !title.trim() || !said.length || !request.toLowerCase().includes(title.trim().toLowerCase())) return ''
  const shared = words(title).some(word => said.some(other => word === other ||
    Math.min(word.length, other.length) > 3 && (word.includes(other) || other.includes(word))))
  return shared ? '' : ` Title: "${title.trim()}".`
}

/** The receipt and the arguments of a withdrawal quote the entry, whether or not the turn had read it. So can everything
 * the model wrote afterwards, and before it another step about saved entries, one that names the same entry, or the
 * program that withdrew it. A later read keeps its checked result. What was done and whether it worked is always told. */
function withoutEndedWords<T extends Step>(steps: readonly T[], withheld: ReadonlySet<Step>, request: string): T[] {
  const ending = steps.filter(endsEntry)
  if (!ending.length) return [...steps]
  const first = steps.indexOf(ending[0]!), stored = (step: Step) => JSON.stringify([input(step), step.result_json])
  const entries = ending.flatMap(step =>
    [...stored(step).matchAll(/unit_id\\*"\s*:\s*\\*"([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/giu)].map(match => match[1]!))
  const programs = ending.flatMap(step => /^(.+):sdk:\d+$/.exec(step.tool_call_id ?? '')?.[1] ?? [])
  const said = words(ending.flatMap(step => [receiptOf(step).entries].flat().map(entry => [object(entry).value ?? '', object(entry).wording ?? ''])))
  return steps.map((step, index) => {
    if (withheld.has(step)) return step
    const names = /^knowledge_/.test(operationOf(step)) || programs.includes(step.tool_call_id ?? '') || entries.some(id => stored(step).includes(id))
    if (index < first && !names) return step
    const reads = isRead(step) || (metadataMap as Record<string, { side_effects: boolean }>)[step.tool_key]?.side_effects === false
    if (reads && !names) return { ...step, input_json: {}, normalized_input_json: {} }
    return receiptOnly(step, `${endsEntry(step) ? '' : titleBeside(step, request, said)} ${WITHHELD_WORDS}`.trim())
  })
}

export async function admitStoppedChatSteps<T extends Step>(db: Kysely<Database>, scope: Scope, steps: readonly T[], request = '') {
  const reads = steps.filter(isRead)
  const refused = new Set<Step>()
  const sessionId = steps.find(step => step.session_id)?.session_id
  const current = async (_db: Kysely<Database>) => true
  if (!reads.length) return { steps: withoutEndedWords(steps, new Set(), request).map(inWordsOnce), withheld: 0, remarks: [] as string[], current,
    isWithheld: (_step: T) => false }

  const { directReadEvidence } = await import('../../ai-employees/canonical/sdk/readEvidence')
  const programIds = reads.flatMap(step => step.tool_key === 'code.run' && step.id ? [step.id] : [])
  const programs = programIds.length ? await (await import('../../ai-employees/canonical/runtime/chatMemoryPassWire'))
    .readStoredProgramSources(db, scope.tenantId, scope.runId, programIds) : new Map<string, ChatSdkReadEvidence>()

  /** Null means the stored row cannot prove what it shows. */
  const evidenceOf = (step: Step): ChatSdkReadEvidence | 'none' | null => {
    // A program that was still running has no result yet, so there is nothing it could show.
    if (step.tool_key === 'code.run') return programs.get(step.id ?? '') ?? (unfinished(step) ? 'none' : null)
    const stored = object(step.result_json)
    const result = Object.hasOwn(stored, 'tool_result') ? stored.tool_result : stored
    try {
      const found = directReadEvidence(typeof result === 'string' ? result : JSON.stringify(result))
      if (found && Object.values(found).some(refs => refs.length)) return found
      return Object.hasOwn(stored, 'persistence') ? null : 'none'
    } catch { return null }
  }

  /** False refuses the sources. An unanswered check throws, so nothing is written from it. */
  const admits = async (database: Kysely<Database>, parts: readonly ChatSdkReadEvidence[],
    replaced: Map<string, ReplacedEntry> = new Map(), own = new Set<string>()) => {
    if (!parts.length) return true
    const { tenantId, userId, threadId, runId } = scope
    if (!userId || !sessionId) return false
    const { assertChatSdkReadEvidenceCurrent, sdkReadGrantFailure } = await import('../../ai-employees/canonical/sdk/sdkHost')
    const { TenantAccessService, TenantAccessError } = await import('../TenantAccessService')
    const access = await new TenantAccessService({ db: database })
      .resolveTenantContextFresh({ userId, requestedTenantId: tenantId })
      .catch(error => { if (error instanceof TenantAccessError && error.statusCode === 403) return null; throw error })
    const member = access?.memberships.find(entry => entry.tenant_id === tenantId)
    if (!member) return false
    const union = <K extends keyof ChatSdkReadEvidence>(key: K) =>
      [...new Set(parts.flatMap(part => part[key] as unknown[]))] as ChatSdkReadEvidence[K]
    try {
      await runWithDatabaseTenantContext({ tenantId, userId, isPlatformAdmin: false,
        tenantRole: member.role === 'platform_admin' ? 'user' : member.role }, () =>
        assertChatSdkReadEvidenceCurrent(database, { tenantId, userId, threadId, runId, sessionId, turnId: scope.turnId ?? undefined }, {
          sourceRefs: union('sourceRefs'), wikiReads: union('wikiReads'),
          noteBodies: union('noteBodies'), dealReceipts: union('dealReceipts') }, undefined, replaced, own))
      return true
    } catch (error) {
      if (sdkReadGrantFailure(error)) return false
      throw error
    }
  }

  const evidence = new Map<Step, ChatSdkReadEvidence>()
  for (const step of reads) {
    const found = evidenceOf(step)
    if (found === null) refused.add(step)
    else if (found !== 'none') evidence.set(step, found)
  }
  // What the turn withdrew or corrected itself may no longer be told, and this text is stored for good. Its own deletion
  // of a task or a contact is no secret.
  const admitsWords = async (parts: readonly ChatSdkReadEvidence[]) => {
    const mine = new Set<string>()
    return await admits(db, parts, undefined, mine) && ![...mine].some(ref => /^(?:atomic_unit|development):/.test(ref))
  }
  if (!await admitsWords([...evidence.values()])) {
    for (const [step, part] of evidence) if (!await admitsWords([part])) refused.add(step)
  }
  // Anything the model started after it could see a refused result may repeat it.
  const seen = [...refused].map(step => time(step.completed_at) ?? time(step.started_at) ?? time(step.created_at) ?? -Infinity)
  const from = seen.length ? Math.min(...seen) : Infinity
  const kept = steps.map(step => {
    const started = time(step.started_at) ?? time(step.created_at)
    if (!refused.has(step) && (from === Infinity || (started !== null && started < from))) return step
    evidence.delete(step)
    return receiptOnly(step)
  })
  // The writer is told like the live turn. What it is told is checked again with everything else.
  const replaced = new Map<string, ReplacedEntry>(), own = new Set<string>()
  if (!await admits(db, [...evidence.values()], replaced, own)) throw new Error('CHAT_REPLY_RECOVERY_SOURCE_CHANGED')
  if (replaced.size) {
    const { replacedSinceRead } = await import('../../ai-employees/canonical/sdk/sdkHost')
    for (const [id, entry] of replaced) if (![...evidence].some(([step, part]) => replacedSinceRead(entry, part, step.started_at ?? step.created_at)))
      replaced.delete(id)
  }
  const { OWN_CHANGES, ownChangeLine, replacedEntryLine } = await import('../../ai-employees/canonical/session/replacedEntries')
  const mine = [...new Set([...own].map(ref => ownChangeLine({ own: ref.startsWith('development:') ? 'atomic_unit:' + ref.slice(ref.lastIndexOf(':') + 1) : ref })))]
  const newer = [...replaced.values()].flatMap(entry => entry.newer?.source ?? [])
  const shown = () => [...evidence.values(), ...(newer.length ? [{ sourceRefs: newer, wikiReads: [], noteBodies: [], dealReceipts: [] }] : [])]
  const withheld = new Set<Step>(kept.filter((step, index) => step !== steps[index]))
  return { steps: withoutEndedWords(kept, withheld, request).map(inWordsOnce), withheld: withheld.size,
    isWithheld: (step: T) => withheld.has(step),
    remarks: [...[...replaced.values()].map(entry => replacedEntryLine(entry)), ...mine.length ? [[OWN_CHANGES, ...mine].join('\n')] : []],
    /** The admitted reads once more, for the moment before a second send and before storing. */
    current: (database: Kysely<Database>) => admits(database, shown()) }
}

// A text can itself quote JSON. A line break stands there right before a word as "\n". Its letter is no
// part of that word.
const kind = String.raw`(?:(?<=\\[nrt])|(?<!\\)\b)[a-z][a-z_]*:`
const start = String.raw`(?:(?<=\\[nrt])|\b)`
const reference = String.raw`(?:${kind})?${start}[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b(?:[#:][\w.-]+)?|${start}evt_[0-9a-f]{20,32}\b|${start}[0-9a-f]{40,64}\b`
// With the brackets or code marks that held nothing else.
const internalReference = new RegExp(String.raw` ?\(\s*(?:${reference})\s*\)| ?\[\s*(?:${reference})\s*\](?!\()|\x60(?:${reference})\x60|(?:${reference})`, 'giu')
const address = /https?:\/\/[^\s"'`<>\\]+|(?<![\w.])\/[a-z][\w-]*(?:[/?][^\s"'`<>)\\]*)/giu

/** Real links stay whole. Every other internal address is bookkeeping and never belongs in prose. */
export function withoutInternalReferences(text: string): string {
  let result = '', from = 0
  const strip = (part: string) => part.replace(internalReference, '')
  for (const match of text.matchAll(address)) {
    result += strip(text.slice(from, match.index)) + match[0]
    from = match.index + match[0].length
  }
  return result + strip(text.slice(from))
}

/** The same for every text inside a value, also in results that are stored as JSON text. The structure is
 * never edited as text, so it cannot break. */
export function valueWithoutInternalReferences(value: unknown, codes: ReadonlySet<string> = new Set()): unknown {
  if (typeof value === 'string') {
    if (/^\s*[[{]/.test(value)) {
      try { return JSON.stringify(valueWithoutInternalReferences(JSON.parse(value), codes)) } catch { /* Ordinary text, or JSON that was cut. */ }
    }
    return withoutFailureCodes(withoutInternalReferences(value), codes, failureInWords)
  }
  if (Array.isArray(value)) return value.map(item => valueWithoutInternalReferences(item, codes))
  if (!value || typeof value !== 'object') return value
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    let name = withoutInternalReferences(key) || 'entry'
    while (Object.hasOwn(result, name)) name += '_'
    result[name] = valueWithoutInternalReferences(item, codes)
  }
  return result
}

const technicalCode = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)$/

/** Every failure code the given steps stored. They name a cause for us and nothing for the reader. */
export function failureCodesOf(steps: readonly { error_json?: unknown; result_json?: unknown }[]): ReadonlySet<string> {
  const codes = new Set<string>()
  const collect = (value: unknown): void => {
    if (typeof value === 'string' && /^\s*[[{]/.test(value)) { try { collect(JSON.parse(value)) } catch { /* Ordinary text. */ } }
    if (!value || typeof value !== 'object') return
    for (const [key, item] of Object.entries(value)) {
      if (/^(?:error|core_error|cause|reason)_code$/.test(key) && typeof item === 'string' && technicalCode.test(item)) codes.add(item)
      else collect(item)
    }
  }
  steps.forEach(step => {
    const code = object(step.error_json).code
    if (typeof code === 'string' && technicalCode.test(code)) codes.add(code)
    collect(step.error_json)
    collect(step.result_json)
  })
  return codes
}

/** The text with every given code said by `word`. */
export function withoutFailureCodes(text: string, codes: ReadonlySet<string>, word: (code: string) => string): string {
  if (!codes.size) return text
  const named = [...codes].sort((a, b) => b.length - a.length).join('|')
  return text.replace(new RegExp(`\`(${named})\`|(?<![\\w-])(${named})(?![\\w-])`, 'g'), (_, marked, plain) => word(marked ?? plain))
}
export const failureInWords = (code: string) => { const text = failureText(code); return text === code ? 'technical failure' : text }
/** The same meaning for a reader who does not call tools. */
const reasonInWords = (code: string) => code === 'SCHEMA_VALIDATION_FAILED' ? 'the details given did not fit'
  : code === 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' ? 'the action was not available at that moment' : failureInWords(code)

// The call was turned away before any work: wrong arguments, or an action that was not loaded.
const notStarted = new Set(['SCHEMA_VALIDATION_FAILED', 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED'])

/** The records a write names, in a comparable form. Empty when it names none. */
function targetOf(step: StoppedChatStep): string {
  return Object.entries(argumentsOf(step)).flatMap(([key, value]) => /(?:^|_)(?:id|ids|ref|refs)$/.test(key) ? [value].flat().map(String) : []).sort().join(' ')
}

// The own tools of each kind of record that data.change can change.
const ownTools: Readonly<Record<string, string>> = { task: 'task_', contact: 'crm_contact_', contact_company: 'crm_contact_',
  company: 'company_', initiative: 'initiative_', note: 'note_' }

// Neither the answer itself nor bookkeeping beside it.
const silent = new Set(['chat_message_create', 'memory_commit'])

/** What the turn really changed, from its own receipts. The server says it above every text that stands in for an answer:
 * a writer who no longer sees the details must never be the one who decides whether something happened. */
/** Something was carried out, or may have been. Then nobody is asked to send the same request again. */
export const mayHaveChanged = (steps: readonly StoppedChatStep[]) =>
  steps.some(step => !silent.has(step.tool_key) && ['done', 'open'].includes(outcomeOf(step) ?? ''))

type ChangeCopy = { language: 'de' | 'en'; askedApproval: string; changedRecord: string }
/** The changes of a turn by what became of them, named for the reader. Absent where there is nothing to name. */
export type ToldChanges = { carriedOut?: string; notCarriedOut?: string; unclear?: string }

export function changesByOutcome(steps: readonly StoppedChatStep[], copy: ChangeCopy): ToldChanges {
  type Try = { outcome: 'done' | 'failed' | 'open'; target: string; started: boolean }
  const tries = new Map<string, Try[]>()
  for (const [index, step] of steps.entries()) {
    const tool = operationOf(step), outcome = outcomeOf(step), general = tool === 'data.change'
    if (!outcome || silent.has(tool) || !general && !Object.hasOwn(TOOL_DIRECTORY_TEXTS, tool)) continue
    // Turned away here, the same change is tried again under the name of its own tool, and that one is told. Without a
    // later try for the same kind of record both are told: a failure named twice is harmless, a hidden one is not.
    const own = general && ownTools[String(argumentsOf(step).entity)]
    if (own && notStarted.has(String(object((step as { error_json?: unknown }).error_json).code)) &&
      steps.slice(index + 1).some(later => outcomeOf(later) && operationOf(later).startsWith(own))) continue
    tries.set(tool, [...tries.get(tool) ?? [], { outcome, target: targetOf(step),
      started: !notStarted.has(String(object((step as { error_json?: unknown }).error_json).code)) }])
  }
  const named = (outcome: Try['outcome']) => {
    const names = [...tries].flatMap(([tool, all]) => {
      // A failure is no news once the same target went through after it, or when the call never got to the work.
      const left = all.filter((item, index) => item.outcome === outcome && (outcome === 'done' ||
        !all.slice(index + 1).some(later => later.outcome === 'done' && (!item.started || !!item.target && later.target === item.target))))
      // Several calls that were turned away before any work are one thing that did not happen.
      const count = left.filter(item => item.started).length || Math.min(1, left.length)
      const text = tool === 'request_user_approval' ? copy.askedApproval : tool === 'data.change' ? copy.changedRecord : (TOOL_DIRECTORY_TEXTS as Record<string, { en: string; de: string }>)[tool]![copy.language]
      return count ? [text + (count > 1 ? ` (${count}×)` : '')] : []
    })
    return names.join(' · ')
  }
  const told = { carriedOut: named('done'), notCarriedOut: named('failed'), unclear: named('open') }
  return Object.fromEntries(Object.entries(told).filter(([, names]) => names))
}

export function whatHappened(steps: readonly StoppedChatStep[], copy: ChangeCopy & Required<ToldChanges>): string {
  const told = changesByOutcome(steps, copy)
  return (['carriedOut', 'notCarriedOut', 'unclear'] as const).flatMap(kind => told[kind] ? [`${copy[kind]} ${told[kind]}`] : []).join('\n')
}
