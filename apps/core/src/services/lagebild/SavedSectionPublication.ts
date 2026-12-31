import type {LagebildPayload} from './types'
const record=(value:unknown):Record<string,any>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:{}
/** Explicit source completion, never a row-count heuristic: an authoritative empty result may publish. */
export function savedSectionIsComplete(payload:LagebildPayload):boolean {
  const snapshot=record(payload.snapshot)
  if(Object.values(record(snapshot.source_status)).some(value=>!['ready','empty'].includes(String(record(value).status))))return false
  if(record(payload.inventory).complete===false)return false
  const hints=record(payload.saved_hints)
  if(record(hints.composition).state==='pending')return false
  return true
}
/** A failed refresh changes metadata, not the authority of the previously admitted snapshot. */
export function savedSectionPayloadReadable(row:{section:string;state:string;payload:unknown}|undefined):Record<string,any> {
  if(!row)return {}
  const payload=record(row.payload)
  if(row.section.startsWith('start_')){
    // A metadata-only first attempt is not a last-good Start snapshot.
    if(!payload.snapshot||!savedSectionIsComplete(payload as LagebildPayload))return {}
  }
  return payload
}
