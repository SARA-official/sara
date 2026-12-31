// One read wave, one actor. A latest-header request may consume a sibling
// sender list only after that list actually returned the newest inbound row.
import { isDeepStrictEqual } from 'node:util'
import { LATEST_MAIL, latestMailSelectors } from './latestMail'
import { object } from '../sdk/returnedPages'
import { parseExactJson } from '../runtime/chatToolReceiptModelView'
import { senderListView } from '../runtime/mailEvidence'

type Row = Record<string, unknown>
type Leaf = { name: string; payload: Row; validationError?: unknown }

function senderList(read: Row, sender: unknown) {
  return read.domain === 'email' && read.answer_contract === 'list' && read.read_mode === 'list' &&
    read.order_by === 'newest_first' && (read.direction === undefined || read.direction === 'inbound') &&
    isDeepStrictEqual(read.participants, sender) &&
    Object.keys(read).every(key => ['domain','answer_contract','read_mode','order_by','direction',
      'participants','status_message','count'].includes(key))
}

// Dependencies point only from headers to list reads. Start producers first,
// without occupying a read slot while waiting for a sibling.
export function runMailAwareWave<T extends Leaf, U>(leaves: readonly T[], run: (call: T, shared?: U) => Promise<U>) {
  const sources = leaves.map(call => {
    if (call.validationError || call.name !== LATEST_MAIL || call.payload.view !== 'headers' || call.payload.page) return -1
    const selectors: Row | undefined = latestMailSelectors(call.payload)
    return selectors ? leaves.findIndex(other => !other.validationError && other.name === 'workspace_read' &&
      senderList(other.payload, selectors.participants)) : -1
  })
  const pending = new Map<number, Promise<U>>()
  const start = (i: number): Promise<U> => {
    const existing = pending.get(i)
    if (existing) return existing
    const source = sources[i]!
    const work = source < 0 ? run(leaves[i]!) : start(source).then(result => run(leaves[i]!, result))
    pending.set(i, work)
    return work
  }
  return Promise.allSettled(leaves.map((_, i) => start(i)))
}

export function headerFromList(sibling: { status: string; tool_use_id: string; payload: Row; result: string }) {
  if (sibling.status !== 'success') return
  const body = parseExactJson(sibling.result)?.value
  if (!object(body) || !object(body.result) || !Array.isArray(body.result.records) ||
      !object(body.result.records[0]) || body.result.records[0].direction !== 'inbound' ||
      !senderListView(body.result, sibling.payload)) return
  return JSON.stringify({ status: 'success', shared_mail_list: sibling.tool_use_id })
}

// Labels address only records this turn has already been authorized to read.
// The normal detail reader rechecks access. Never expose database references.
export function createMailPaths() {
  const paths = new Map<string,string>()
  const labels = new Map<string,string>()
  function attach(payload: Row, result: string) {
    if (payload.domain !== 'email' || payload.read_mode !== 'list' || payload.answer_contract !== 'list' ||
        payload.order_by !== 'newest_first' || payload.include_latest_body) return result
    const body = parseExactJson(result)?.value
    if (!object(body) || !object(body.result) || !Array.isArray(body.result.records) ||
        !object(body.result.read_adapter_meta) || body.result.read_adapter_meta.query_shape !== 'email.sender_recency' ||
        !object(body.result.provenance) || !Array.isArray(body.result.provenance.source_refs)) return result
    const refs = new Set(body.result.provenance.source_refs)
    const rows = body.result.records
    if (!rows.length || !rows.every(row => object(row) && typeof row.ref === 'string' &&
        row.ref.startsWith('email_message:') && refs.has(row.ref))) return result
    const pathsForPage = rows.map(row => {
      const label = labels.get(row.ref) ?? 'Mail ' + (labels.size + 1)
      labels.set(row.ref, label)
      paths.set(label, row.ref)
      return label
    })
    return JSON.stringify({ ...body, result: { ...body.result, mail_detail_paths: pathsForPage } })
  }
  function resolve(payload: Row) {
    if (payload.domain !== 'email' || payload.read_mode !== 'detail') return payload
    const resolveRef = (ref: unknown) => typeof ref === 'string' ? paths.get(ref) ?? ref : ref
    return { ...payload, ...('record_ref' in payload && { record_ref: resolveRef(payload.record_ref) }),
      ...(Array.isArray(payload.record_refs) && { record_refs: payload.record_refs.map(resolveRef) }) }
  }
  return { attach, resolve }
}
