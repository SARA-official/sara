import type { Original } from '../runtime/compactedTurns'
import type { ChatFile } from '../../../db/operations/chatFiles'
import type { CanonicalAgentToolReferenceStore as Store, CanonicalAgentWorkspaceSourceReference as Source, DocumentReadReference } from '../tools/executor/references'
import { chatPathsForReplay } from '../tools/executor/chatPaths'
import { createRecordHandles, otherContactRef } from './recordHandles'
import { recordHref } from './recordHref'

// Every kind of record a read shows under a heading of its own.
const NUMBERED = new Set(['atomic_unit', 'email_message', 'chat_thread', 'calendar', 'calendar_event', 'task', 'note', 'person', 'contact', 'company',
  'asset', 'initiative', 'board', 'record_type', 'board_record', 'custom_entity_record', 'routine', 'planner_report', 'product_help'])

function admitted(source: Source) {
  const { entity_id: id, entity_type: type } = source
  return source.tool === 'workspace_read' && source.purpose === 'result' && source.title && type &&
    (NUMBERED.has(type) || type === 'chat_message' && source.url?.startsWith('/chat?conversation=') && source.read_receipt) &&
    id?.startsWith(type + ':') && id.length > type.length + 1 &&
    source.evidence_ids?.includes(id) ? id : undefined
}

/** Whether a reference or an address belongs to the conversation the turn runs in. That one is never a source. */
export const inChat = (threadId: string | undefined, value: unknown) => Boolean(threadId) && typeof value === 'string' &&
  (value.startsWith('chat_thread:' + threadId) || value.includes('/chat?conversation=' + threadId))
export const ofChat = (threadId: string | undefined, source: Source) =>
  [source.entity_id, source.url, source.citation].some(value => inChat(threadId, value))

function sourceTitles(current: readonly Source[]) {
  const titles = new Map<string, Source | null>()
  for (const source of current) {
    const id = admitted(source)
    if (!id) continue
    const labels = source.entity_type === 'email_message' && source.priorMailDisplay
      ? [source.title, source.priorMailDisplay] : [source.title]
    for (const label of labels) {
      const previous = titles.get(label)
      titles.set(label, previous === undefined || previous?.entity_id === id ? source : null)
    }
  }
  return titles
}

export type CitationHeading = ((title: string, ref: unknown) => string) & {
  handle?: (ref: string) => string
  /** The sign of a record that already has a number and can still be opened by it. */
  sign?: (ref: string) => string | undefined
  /** True for the conversation of this turn. It is printed without a number. */
  own?: (ref: string) => boolean
  /** Notes this turn has already printed. They are said once and referred to afterwards. */
  stated?: Set<string>
  knowledgeTally?: () => string
  project?: (render: () => string | undefined) => string | undefined
}
export type CitationSelections = readonly (Source | undefined)[]

// Server-only metadata of the logical checkpoint. A sign reserves a place, never access.
// Keep the reader's label and observation, not the contents of the page or its paging token.
export type ChatSigns = {
  runId: string
  records: string[]
  selections: { number: number; source: Source }[]
  numberCeiling: number
  documents: Pick<DocumentReadReference, 'ref' | 'assetRef' | 'assetVersionId'>[]
  cursor: number
  documentCeiling?: number
  paths?: [string, string][]
}

type History = {
  signs?: readonly ChatSigns[]
  originals?: readonly Pick<Original, 'kind' | 'closed' | 'sourceRefs' | 'runId'>[]
  earlier?: readonly Pick<ChatFile, 'assetId' | 'versionId'>[]
  authorized?: Iterable<string>
}

/** A partial page can only print a number already issued to this record. The original
 * reader checks which rows are still open before rendering any of their signs. */
export function storedHeadings(signs: readonly ChatSigns[]): CitationHeading {
  const signsByRef = new Map<string, string>()
  const handles = createRecordHandles(() => undefined)
  for (const ref of signs.at(-1)?.records ?? []) signsByRef.set(ref, handles.label(ref))
  for (const turn of signs) {
    for (const { number, source } of turn.selections) {
      const id = admitted(source)
      if (id) signsByRef.set(id, '[' + number + ']')
    }
  }
  const cite: CitationHeading = (_, ref) => typeof ref === 'string' && signsByRef.has(ref) ? signsByRef.get(ref) + ' ' : ''
  cite.sign = ref => signsByRef.get(ref)
  return cite
}

function openSources(originals: History['originals']) {
  const runs = new Map<string, Set<string>>()
  for (const row of originals ?? []) {
    if (row.closed || row.kind !== 'tool_result' || !row.runId) continue
    const refs = runs.get(row.runId) ?? new Set<string>()
    for (const ref of row.sourceRefs) refs.add(ref)
    runs.set(row.runId, refs)
  }
  return runs
}

// New numbers follow display order, never parallel read completion.
// Only the reader's heading renderer can issue numbers. Never scan quoted Markdown.
export function createCitationChoices(previous?: {
  sources: readonly Source[]
  items: readonly { title: string; number?: number }[]
  numberCeiling?: number
} | null, records: readonly string[] = [], threadId?: string, history: History = {}) {
  const selections: (Source | undefined)[] = []
  const numbers = new Map<string, number>()
  const positionOf = (ref: string) => numbers.get(ref) ?? numbers.get(otherContactRef(ref))
  const prior = history.signs ?? []
  const open = openSources(history.originals)
  const attached = new Set(history.earlier?.map(file => 'asset:' + file.assetId + ':' + file.versionId))
  const carried = new Map<Source, string>()
  const written = new Map<number, Source>()
  // A withdrawn original leaves its number reserved. Only an open step in the same
  // run or the exact authorized file version can restore its server-issued source.
  selections.length = previous?.numberCeiling ?? 0
  for (const turn of prior) {
    selections.length = Math.max(selections.length, turn.numberCeiling)
    for (const { number, source } of turn.selections) {
      const id = admitted(source)
      if (!id || ofChat(threadId, source)) continue
      numbers.set(id, number)
      if (open.get(turn.runId)?.has(id) || id.startsWith('asset:') && turn.documents.some(doc =>
        doc.assetRef === id && attached.has(id + ':' + doc.assetVersionId))) {
        // A later read can update the observation in the live store. Keep the
        // immutable checkpoint separate from this turn's working reference.
        const current = { ...source }
        selections[number - 1] = current
        carried.set(current, turn.runId)
      }
    }
  }
  previous?.items.forEach((item, index) => {
    const source = previous.sources[index]
    const id = source && admitted(source)
    if (!source || !id || source.title !== item.title || ofChat(threadId, source)) return
    const known = positionOf(id)
    // Legacy answers carry only their own numbers. Never let a newly reconstructed
    // order from the last answer overwrite positions of the conversation.
    if (!known && prior.length) return
    const number = known ?? item.number ?? index + 1
    numbers.set(id, number)
    selections[number - 1] = source
    if (!known) written.set(number, source)
  })

  // Count displayed originals, never quoted title strings, candidate pools or hidden broker pages.
  // Reusing a prior turn's citation number still counts as a read in this turn.
  const displayed: string[] = []
  const stated = new Set<string>()
  let issued: readonly Source[] = [...previous?.sources ?? [], ...carried.keys()]
  // Only an original this turn still holds can be opened by its number.
  const handles = createRecordHandles(position => {
    const source = selections[position - 1]
    return source && issued.includes(source) ? admitted(source) : undefined
  }, ref => issued.some(source => admitted(source) === ref))
  // A record that has since been withheld still occupies its slot but cannot
  // be named by the old sign. An authorized read can show the same sign again.
  const authorized = new Set(history.authorized ?? records)
  const openRecords = new Set<string>()
  for (const refs of open.values()) for (const ref of refs) openRecords.add(ref)
  for (const ref of [...prior.at(-1)?.records ?? [], ...records])
    handles.label(ref, authorized.has(ref) || openRecords.has(ref) || openRecords.has(otherContactRef(ref)))
  if (threadId) handles.name('this chat', 'chat_thread:' + threadId)
  function headings(current: readonly Source[]): CitationHeading {
    issued = current
    const originals = new Map<string, Source>()
    for (const source of current) {
      const id = admitted(source)
      if (id) originals.set(id, source)
    }
    let changes: (() => void)[] | undefined
    const heading: CitationHeading = (title, ref) => {
      const source = typeof ref === 'string' ? originals.get(ref) : undefined
      if (!source?.entity_id || source.title !== title || ofChat(threadId, source)) return ''
      const id = source.entity_id
      const known = positionOf(id), number = known ?? selections.length + 1
      const priorSource = selections[number - 1], priorEntry = written.get(number)
      changes?.push(() => {
        if (!known) numbers.delete(id)
        selections[number - 1] = priorSource
        if (priorEntry) written.set(number, priorEntry)
        else written.delete(number)
      })
      if (!known) numbers.set(id, number)
      selections[number - 1] = source
      written.set(number, source)
      if (source.entity_type === 'atomic_unit') displayed.push(id)
      return '[' + number + '] '
    }
    heading.handle = ref => handles.label(ref)
    heading.own = ref => inChat(threadId, ref)
    heading.sign = ref => {
      const position = numbers.get(ref) ?? numbers.get(otherContactRef(ref)), source = position === undefined ? undefined : selections[position - 1]
      return source && issued.includes(source) ? '[' + position + ']' : undefined
    }
    heading.stated = stated
    heading.knowledgeTally = () => {
      const distinct = new Set(displayed).size
      return distinct === displayed.length ? '' :
        `Numbered knowledge entries shown this turn across reads: ${displayed.length}, ${distinct} distinct originals. Each search has its own candidate pool.`
    }
    // A later page may invalidate a whole projection. Never authorize a number
    // for a heading that was discarded, or disturb previously issued numbers.
    heading.project = render => {
      const start = selections.length
      const shown = displayed.length
      const outer = changes
      changes = []
      let output: string | undefined
      try {
        output = render()
        return output
      } finally {
        if (!output) {
          displayed.length = shown
          for (const undo of changes.reverse()) undo()
          selections.length = start
        } else if (outer) for (const undo of changes) outer.push(undo)
        changes = outer
      }
    }
    return heading
  }
  // Rebind issued file signs to this run only for the same version. Never carry a page token.
  const earlierDocuments = new Set<string>()
  let chatPaths: ReturnType<typeof chatPathsForReplay>
  const restoredPaths = new Map<string, string>()
  function restore(store: Store, scope: { tenantId: string; actorId: string; runId: string }) {
    chatPaths = chatPathsForReplay(store, { tenantId: scope.tenantId, userId: scope.actorId, runtime: { runId: scope.runId } })
    for (const turn of prior) {
      for (const [label, ref] of turn.paths ?? []) {
        if (!label.startsWith('Chat ') || !ref.split('/').every(id => open.get(turn.runId)?.has(id))) continue
        chatPaths?.add(label, ref)
        restoredPaths.set(label, ref)
      }
      store.documentReferenceSequence = Math.max(store.documentReferenceSequence ?? 0, turn.documentCeiling ?? 0)
      store.documentCursorSequence = Math.max(store.documentCursorSequence ?? 0, turn.cursor)
      for (const doc of turn.documents) {
        const { assetRef, assetVersionId } = doc
        store.documentReferenceSequence = Math.max(store.documentReferenceSequence ?? 0, Number(doc.ref.slice(6)))
        const refs = open.get(turn.runId)
        if (!attached.has(assetRef + ':' + assetVersionId) &&
            !(refs?.has(assetRef) && refs.has('asset_version:' + assetVersionId))) continue
        store.documentReferences ??= new Map()
        store.documentReferences.set(doc.ref, { ...doc, ...scope })
        earlierDocuments.add(doc.ref)
      }
    }
    const current = store.currentTurnWorkspaceSources
    for (const source of selections) if (source && carried.has(source)) current.push(source)
    issued = current
  }
  function checkpoint(runId: string, store: Store): ChatSigns {
    const entries = [...written].map(([number, source]) => {
      const { entity_id, entity_type, kind, title, tool, purpose, read_receipt, as_of } = source
      return { number, source: { entity_id, entity_type, kind, title, tool, purpose, read_receipt, as_of,
        evidence_ids: [entity_id!], ...(entity_type === 'chat_message' ? { url: source.url } : {}) } }
    })
    const paths: [string, string][] = []
    for (const [label, ref] of chatPaths?.paths ?? []) if (ref && label.startsWith('Chat ') && !restoredPaths.has(label)) paths.push([label, ref])
    return { runId, records: handles.records(), selections: entries, numberCeiling: selections.length, ...(paths.length ? { paths } : {}),
      documents: [...store.documentReferences?.values() ?? []].filter(doc => !earlierDocuments.has(doc.ref))
        .map(({ ref, assetRef, assetVersionId }) => ({ ref, assetRef, assetVersionId })), cursor: store.documentCursorSequence ?? 0 }
  }
  let originals = history.originals
  function recheck(store: Store, rows: History['originals'], withdrawn?: ReadonlySet<string>) {
    if (rows === originals && !withdrawn?.size) return
    originals = rows
    const allowed = openSources(rows)
    const visible = new Set<string>()
    for (const refs of allowed.values()) for (const ref of refs) visible.add(ref)
    for (const ref of openRecords) if (!visible.has(ref) && !authorized.has(ref)) handles.withdraw(ref)
    for (const ref of withdrawn ?? []) handles.withdraw(ref)
    const current = store.currentTurnWorkspaceSources
    const remove = (source: Source) => {
      const id = source.entity_id, run = carried.get(source)
      return id && (withdrawn?.has(id) || run && open.get(run)?.has(id) && !allowed.get(run)?.has(id))
    }
    for (let i = current.length - 1; i >= 0; i--) if (remove(current[i]!)) current.splice(i, 1)
    selections.forEach((source, i) => { if (source && remove(source)) selections[i] = undefined })
    for (const [label, ref] of restoredPaths) {
      const ids = ref.split('/')
      if (ids.some(id => withdrawn?.has(id)) || ![...allowed.values()].some(refs => ids.every(id => refs.has(id))))
        chatPaths?.paths.delete(label)
    }
    for (const ref of earlierDocuments) {
      const doc = store.documentReferences?.get(ref)
      if (doc && (withdrawn?.has(doc.assetRef) || !attached.has(doc.assetRef + ':' + doc.assetVersionId) &&
          ![...allowed.values()].some(refs => refs.has(doc.assetRef) && refs.has('asset_version:' + doc.assetVersionId))))
        store.documentReferences!.delete(ref)
    }
  }
  function withdrawFiles(store: Store, files: readonly Pick<ChatFile, 'assetId' | 'versionId'>[]) {
    const removed = new Set<string>()
    for (const file of files) {
      const ref = 'asset:' + file.assetId
      attached.delete(ref + ':' + file.versionId)
      removed.add(ref)
    }
    if (!removed.size) return
    for (const [sign, doc] of store.documentReferences ?? [])
      if (removed.has(doc.assetRef) && !attached.has(doc.assetRef + ':' + doc.assetVersionId)) store.documentReferences!.delete(sign)
    recheck(store, originals, removed)
  }
  return { headings, restore, checkpoint, recheck, withdrawFiles, selections: selections as CitationSelections, resolve: handles.resolve,
    /** Where a link of the answer leads that names a record by its sign, such as "Task_1". */
    href: (target: string) => recordHref(handles.resolve({ record_ref: target.replaceAll('_', ' ') }).record_ref) }
}

/** The numbers in the answer are its selection, written as text or through the reply tool. A list only
 * adds what carries no number there. All pass the same binding, so a withdrawn or invented number is
 * reported as unlinked, never dropped. Code, links and images are ordinary text, and without an
 * issued number so is every bracket. */
export function answerSources(text: string, listed: readonly unknown[] | undefined, selections: CitationSelections) {
  const named = new Set<unknown>()
  if (selections.length) {
    const linkTarget = /^[ \t]*\[([^\][\n]+)\]:[ \t]*(?:https?:|mailto:|\/|<)\S*/gm
    const targets = new Set([...text.matchAll(linkTarget)].map(match => match[1]))
    // A year in brackets is text unless that many originals were numbered.
    const cites = (number: number) => number <= selections.length || number < 1900 || number > 2100
    const prose = text
      .replace(/^[ \t>]*(?:[-*+] +|\d+\. +)?(`{3,}(?![^\n]*`)|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t>]*\1[`~]*[ \t]*(?=\n|(?![\s\S]))|(?![\s\S]))|(?![\s\S]))/gm, ' ')
      .replace(/(?<!`)(`+)(?!`)(?:(?!\n[ \t]*\n)[\s\S])*?(?<!`)\1(?!`)|<(code|pre)\b[^>]*>[\s\S]*?<\/\2>/gi, ' ')
      // "[text][1]" is a link only if the answer also defines "[1]: https://…".
      .replace(/\[[^\][\n]*[^\][\d\s,–-][^\][\n]*\]\[([^\][\n]*)\]/g, (link, label) => targets.has(label) ? ' ' : link)
      .replace(linkTarget, ' ')
    for (const [, first, last] of prose.matchAll(/(?<!!)\[([1-9]\d{0,5}(?:\s*,\s*[1-9]\d{0,5})*)\](?![(=])(?:\s*[-–]\s*\[([1-9]\d{0,5})\](?!\())?/g)) {
      const numbers = first!.split(',').map(Number)
      for (const number of numbers) if (cites(number)) named.add(number)
      if (!last || !cites(Number(last))) continue
      // "[7]–[10]" cites everything between, as far as numbers were issued at all.
      if (Number(last) <= selections.length) for (let n = numbers.at(-1)! + 1; n < Number(last); n++) named.add(n)
      named.add(Number(last))
    }
  }
  const sources = [...new Set([...named, ...listed ?? []])]
  return sources.length ? sources : undefined
}

/** A number can select only an issued original still present in this turn's
 * reference store. An invalid position must never become a title/history lookup. */
export function bindKnowledgeCitations(proposed: unknown[], current: readonly Source[], selections?: CitationSelections) {
  const titles = sourceTitles(current)
  const present = new Set(current)
  return proposed.map(value => {
    if (typeof value === 'number') {
      const source = Number.isSafeInteger(value) && value > 0 ? selections?.[value - 1] : undefined
      const id = source && present.has(source) && admitted(source)
      return id ? { ref: id } : {}
    }
    const source = typeof value === 'string' ? { ref: value } : value
    if (!source || typeof source !== 'object' || Array.isArray(source)) return source
    const record = source as Record<string, unknown>
    const ref = record.ref ?? record.reference
    if (typeof ref !== 'string' || (record.ref && record.reference && record.ref !== record.reference)) return source
    const id = titles.get(ref)?.entity_id
    if (!id) return source
    return { ...record, ref: id, ...(record.reference ? { reference: id } : {}) }
  })
}

/** Only cards accepted by the citation resolver can enter conversation focus.
 * The model's compatibility list, if present, has no authority over dates or labels. */
export function focusSourcesFromReceipts(sources: unknown): { reference: string; as_of: string | null }[] {
  if (!Array.isArray(sources)) return []
  return sources.flatMap(source => {
    if (!source || typeof source !== 'object' || typeof source.title !== 'string' || !source.title.trim()) return []
    return [{ reference: source.title, as_of: typeof source.as_of === 'string' && source.as_of.trim() ? source.as_of : null }]
  })
}
