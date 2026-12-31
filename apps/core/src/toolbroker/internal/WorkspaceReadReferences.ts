import { withEmailReferenceReadBatch } from '../../services/retrieval/EmailReferenceReadBatch'
import { ToolBrokerError } from '../errors/ToolBrokerError'
import { unpadded } from '../../ai-employees/canonical/runtime/searchContent'
import type { ToolBrokerInternalExecution, ToolBrokerInternalExecutionInput } from './InternalCapabilityExecutors'

/** Lists select the SAME singular reader; native cursors remain bound to each exact reference. */
export function workspaceReferenceSelectors(workspace: Record<string, any> | undefined): Record<string, any>[] | null {
  if (!workspace || workspace.thread_refs === undefined && workspace.record_refs === undefined) return null
  const threads = workspace.thread_refs !== undefined
  const refs = threads ? workspace.thread_refs : workspace.record_refs
  if (workspace.domain !== 'email' || !Array.isArray(refs) || !refs.length ||
      refs.some(ref => typeof ref !== 'string' || !ref.startsWith(threads ? 'email_thread:' : 'email_message:')) ||
      workspace.thread_refs !== undefined && workspace.record_refs !== undefined ||
      workspace.thread_ref !== undefined || workspace.record_ref !== undefined || workspace.email_cursor !== undefined ||
      workspace.read_mode !== (threads ? 'thread' : 'detail')) {
    throw new ToolBrokerError({ code: 'INVALID_ARGUMENT', message: 'Use one email thread_refs or record_refs list with its matching read_mode and no singular reference/cursor. Continue each returned page with its singular reference and native email_cursor.', retryable: false })
  }
  const { thread_refs: _threads, record_refs: _records, ...selectors } = workspace
  return refs.map(ref => ({ ...selectors, [threads ? 'thread_ref' : 'record_ref']: ref }))
}

/** No widened lookup: a reference that the singular reader cannot serve is refused. */
export function assertReadableWorkspaceReference(workspace: Record<string, any>, records: readonly unknown[]): void {
  if (workspace.domain === 'email' && (workspace.thread_ref || workspace.record_ref) && !records.length)
    throw new ToolBrokerError({ code: 'AUTHORIZATION_DENIED', message: "The requested mail reference is not currently readable in the acting user's authorized mailbox/tenant/AI scope.", retryable: false })
}

export async function readWorkspaceReferences<T>(workspace: Record<string, any>, read: (selectors: Record<string, any>, index: number) => Promise<T>) {
  const selectors = workspaceReferenceSelectors(workspace)!
  return withEmailReferenceReadBatch(workspace.thread_refs ? 'thread' : 'detail',
    selectors.map(item => item.thread_ref ?? item.record_ref), async () => {
      // Enter every leaf's validation/audit before the shared SQL source set is consumed.
      // Physical work is queued by the finite one-client batch scope; no new pool capacity.
      const settled = await Promise.allSettled(selectors.map(async (item, index) => ({
        ref: item.thread_ref ?? item.record_ref, page: await read(item, index),
      })))
      const failed = settled.find((item): item is PromiseRejectedResult => item.status === 'rejected')
      if (failed) throw failed.reason
      return settled.map(item => (item as PromiseFulfilledResult<{ref: string; page: T}>).value)
    })
}

type ReferencePage = { ref: string; page: Omit<ToolBrokerInternalExecution, 'sourceAuthorization'> }

/** The same mail without its second and third copy, so that more mails fit on one page. The text by speaker holds
 * every segment, and the reader's sentences stand in its own report. */
function once(page: ReferencePage['page']): ReferencePage['page'] {
  const reported = page.read_adapter_meta?.limitations
  return { ...page, ...(JSON.stringify(reported) === JSON.stringify(page.limitations) ? { limitations: [] } : {}),
    records: page.records.map(record => {
      if (!record || typeof record !== 'object' || typeof (record as Record<string, unknown>).speaker_text !== 'string') return record
      const { segments: _segments, ...mail } = record as Record<string, unknown>
      for (const key of ['body_preview', 'speaker_text']) if (typeof mail[key] === 'string') mail[key] = unpadded(mail[key])
      return mail
    }) }
}

function referenceEnvelope(pages: ReferencePage[], omittedRefs: string[], listOmittedRefs = true): ToolBrokerInternalExecution {
  const limitations = ['Each reference has its own native first page and continuation in page.continuation/read_adapter_meta. Continue with the singular reference; this envelope is not an exhausted conversation.']
  const omittedCount = omittedRefs.length
  const requestedCount = pages.length + omittedCount
  if (omittedCount) {
    limitations.push(listOmittedRefs
      ? `${omittedCount} of ${requestedCount} references follow: ${omittedRefs.join(', ')}. Read them with another call in the same read mode using exactly these references, or individually with record_ref or thread_ref.`
      : `${omittedCount} of ${requestedCount} references remain unlisted because the reference notice exceeds the result budget. Read the remaining references from the original request in smaller groups using the same read mode.`)
  }

  return {
    status: omittedCount > 0 || pages.some(item => item.page.status === 'partial') ? 'partial' : 'success',
    records: pages, source_refs: [...new Set(pages.flatMap(item => item.page.source_refs))],
    limitations,
    complete_for_request: omittedCount === 0 && pages.every(item => item.page.complete_for_request), returned_count: pages.length,
    examined_count: pages.reduce((n, item) => n + item.page.examined_count, 0), omitted_count: omittedCount,
    has_more: omittedCount > 0 || pages.some(item => item.page.has_more), negative_claims_allowed: false,
    effective_query_terms: [], dropped_query_terms: [], order_by: 'requested_reference_order', candidate_pool_limit: requestedCount,
  }
}

/** All leaves retain native authorization, audit and continuations inside one finite source batch. */
export async function executeWorkspaceReferenceList(input: ToolBrokerInternalExecutionInput,
  execute: (child: ToolBrokerInternalExecutionInput) => Promise<ToolBrokerInternalExecution>): Promise<ToolBrokerInternalExecution> {
  const workspace = input.intent.workspace!
  const refs: string[] = workspace.domain === 'email' ? workspace.thread_refs ?? workspace.record_refs ?? [] : []
  const { resultFits } = input
  const followingRefs = refs.slice(1)
  // When the full notice alone exceeds the budget, keep the page and name the exact unlisted count.
  const listOmittedRefs = !resultFits || followingRefs.length === 0 || resultFits(referenceEnvelope([], followingRefs))
  const pages = await readWorkspaceReferences(workspace, async (selectors, index) => {
    input.signal.throwIfAborted()
    const ref = refs[index]!
    const leafFits = resultFits && (({ sourceAuthorization: _serverAuthority, ...page }: ToolBrokerInternalExecution) =>
      // The first page may have to carry the entire list of follow-up references.
      resultFits(referenceEnvelope([{ ref, page }], index === 0 ? followingRefs : [], listOmittedRefs)))
    const page = await execute({ ...input, intent: { ...input.intent, workspace: selectors } as typeof input.intent, resultFits: leafFits })
    assertReadableWorkspaceReference(selectors, page.records)
    const { sourceAuthorization: _serverAuthority, ...publicPage } = page
    return once(publicPage)
  })

  if (!resultFits) return referenceEnvelope(pages, [])
  const first = referenceEnvelope(pages.slice(0, 1), followingRefs, listOmittedRefs)
  if (!listOmittedRefs) {
    // The count-only notice has fixed wording. Adding whole pages only grows the envelope.
    // Measure up from the first page so an oversized request never serializes all page bodies at once.
    let delivery = first
    for (let count = 2; count <= pages.length; count++) {
      const envelope = referenceEnvelope(pages.slice(0, count), refs.slice(count), false)
      if (!resultFits(envelope)) break
      delivery = envelope
    }
    return delivery
  }
  for (let count = pages.length; count > 1; count--) {
    const envelope = referenceEnvelope(pages.slice(0, count), refs.slice(count))
    if (resultFits(envelope)) return envelope
  }
  return first
}
