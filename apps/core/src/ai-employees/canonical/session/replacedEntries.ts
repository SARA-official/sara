// An entry that a later observation replaced stays what the reader was allowed to see. The turn keeps
// its thinking and its reads and only learns, once per entry, that a newer version exists.
import type { ReplacedEntry } from '../runtime/knowledgePage'
import { knowledgeTime } from '../runtime/knowledgePresentation'
import type { ChatSdkReadEvidence } from '../sdk/sdkHost'
import type { CanonicalAgentWorkspaceSourceReference as Source } from '../tools/executor/references'
import { bindKnowledgeCitations, type CitationSelections } from './knowledgeCitations'

/** A newer version took its place, or this turn itself withdrew, corrected, deleted or merged it away. */
export type ChangedEntry = ReplacedEntry | { id: string; own: string }

const PREVIEW = 120

/** The last evidence check found a cited entry replaced. Nothing was written yet: say so and ask again. */
export class AnswerNeedsRound extends Error {
  constructor() { super('CHAT_ANSWER_NEEDS_ROUND'); this.name = 'AnswerNeedsRound' }
}

/** The writer did not send this text and said why. The model gets one round to correct it. */
export class AnswerRefused extends AnswerNeedsRound {
  constructor(readonly reason: string) { super(); this.name = 'AnswerRefused' }
}

export function replacedEntryLine(entry: ReplacedEntry, selections: CitationSelections = []): string {
  const position = selections.findIndex(source => source?.entity_id === 'atomic_unit:' + entry.id)
  const title = selections[position]?.title ?? (entry.original.length > PREVIEW ? entry.original.slice(0, PREVIEW) + '…' : entry.original)
  return `- ${position < 0 ? '' : `[${position + 1}] `}"${title}" (${knowledgeTime(entry.observedAt)}) has been replaced since you read it. ` +
    (entry.newer ? `Newer version, ${knowledgeTime(entry.newer.observedAt)}: ${entry.newer.original}`
      : 'Its newer version cannot be shown here. Read the subject again if you need the current state.')
}

export const OWN_CHANGES = 'You changed, withdrew or deleted this yourself in this turn. What you had read of it is no longer current. ' +
  'Do not state it as a fact and do not cite it:'

export function ownChangeLine({ own }: { own: string }, selections: CitationSelections = []): string {
  const position = selections.findIndex(source => source?.entity_id === own)
  const kind = own.startsWith('atomic_unit:') ? 'A knowledge entry' : own.startsWith('task:') ? 'A task' : 'A contact'
  return '- ' + (position < 0 ? kind + ' you read' : `[${position + 1}] "${selections[position]!.title}"`)
}

export function createReplacedEntries() {
  const known = new Map<string, ChangedEntry>()
  const told = new Set<string>()
  const untold = () => [...known.values()].filter(entry => !told.has(entry.id))
  return {
    add(entries: ReadonlyMap<string, ChangedEntry>) { entries.forEach((entry, id) => { if (!known.has(id)) known.set(id, entry) }) },
    /** The lines not yet given to the model. */
    take(selections: CitationSelections): string | undefined {
      const entries = untold()
      if (!entries.length) return
      for (const entry of entries) told.add(entry.id)
      const own = entries.flatMap(entry => 'own' in entry ? [ownChangeLine(entry, selections)] : [])
      const replaced = entries.flatMap(entry => 'own' in entry ? [] : [replacedEntryLine(entry, selections)])
      return [
        ...(replaced.length ? ['Replaced while you worked. What you read stays valid as of its date. Use the newer version for the current state:', ...replaced] : []),
        ...(own.length ? [OWN_CHANGES, ...own] : []),
      ].join('\n')
    },
    /** The newer versions the model was given. They stand under the same checks as anything it read. */
    sources: (): ChatSdkReadEvidence => ({ wikiReads: [], noteBodies: [], dealReceipts: [],
      sourceRefs: [...told].flatMap(id => {
        const entry = known.get(id)
        return entry && !('own' in entry) ? entry.newer?.source ?? [] : []
      }) }),
    /** What this turn took back itself. It no longer supports a statement. */
    ended: () => new Set([...known.values()].flatMap(entry => 'own' in entry && told.has(entry.id) ? [entry.own] : [])),
    /** Does this answer rest on an entry whose replacement the model has not been told about? */
    cited(sources: unknown, current: readonly Source[], selections: CitationSelections): boolean {
      const open = new Set(untold().map(entry => 'own' in entry ? entry.own : 'atomic_unit:' + entry.id))
      return open.size > 0 && Array.isArray(sources) && bindKnowledgeCitations(sources, current, selections)
        .some(source => !!source && typeof source === 'object' && open.has(String((source as { ref?: unknown }).ref)))
    },
  }
}

/** Beside the last tool result, where the model reads the server's other remarks about its reads. */
export function withServerNote<T extends { content: string }>(message: T, note: string | undefined): T {
  if (!note) return message
  const batch = JSON.parse(message.content) as { tool_results: { diagnostic?: string }[] }
  const last = batch.tool_results.at(-1)!
  last.diagnostic = [last.diagnostic, note].filter(Boolean).join('\n\n')
  return { ...message, content: JSON.stringify(batch, null, 2) }
}
