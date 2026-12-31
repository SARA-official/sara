// One source the reader may not see does not cost the others. The check names what it refused. Every record that is that
// source or names it leaves the page, whole: a file goes with the mail it came in. The page says how many are missing,
// and the rest is checked again before anyone sees it.

type Row = Record<string, unknown>
const isRow = (value: unknown): value is Row => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const row = (value: unknown): Row => isRow(value) ? value : {}

export const refusedId = (ref: string) => ref.slice(ref.lastIndexOf(':') + 1).toLowerCase()
/** Texts long enough to be recognised elsewhere on the page. */
const wording = (value: unknown): string[] => typeof value === 'string' ? value.trim().length >= 24 ? [value.trim()] : []
  : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, item]) => /(?:^|_)refs?$/.test(key) ? [] : wording(item)) : []

const note = (count: number) => `${count} ${count === 1 ? 'entry' : 'entries'} of this page left out: the source check does not allow ${count === 1 ? 'it' : 'them'}. Name the number if completeness matters.`
const germanNote = (count: number) => count === 1 ? 'Ein Eintrag dieser Seite fehlt: Die Rechteprüfung lässt ihn nicht zu.'
  : `${count} Einträge dieser Seite fehlen: Die Rechteprüfung lässt sie nicht zu.`

/** The same page without the records of these sources. Undefined when no record is left, or when something of the
 * removed ones would stay beside the records: then nothing of the page can be shown. */
export function withoutRefusedSources(result: Row, refused: ReadonlySet<string>): Row | undefined {
  const page = result.result !== undefined ? row(result.result) : result
  if (!refused.size || !Array.isArray(page.records)) return
  const ids = [...refused].map(refusedId)
  const names = (value: unknown) => { const text = (JSON.stringify(value) ?? '').toLowerCase(); return ids.some(id => text.includes(id)) }
  const stays = page.records.map(record => !names(record))
  const records = page.records.filter((_, index) => stays[index]), gone = page.records.filter((_, index) => !stays[index])
  if (!records.length || !gone.length) return
  const parts = Array.isArray(page.page_metadata) ? page.page_metadata.map(row) : []
  if (parts.length && parts.reduce((sum, part) => sum + Number(part.record_count), 0) !== page.records.length) return
  // What only a removed record rests on is no source of the rest.
  const left = JSON.stringify(records), before = JSON.stringify(gone)
  const refs = (value: unknown) => Array.isArray(value) ? value.filter(ref => typeof ref !== 'string' || !ids.includes(refusedId(ref)) && (left.includes(ref) || !before.includes(ref))) : value
  const coverage = (value: unknown, missing: number) => !isRow(value) ? value : { ...value, status: 'partial', predicate_exhausted: false, complete_for_request: false, negative_claims_allowed: false,
    ...(value.completeness === undefined ? {} : { completeness: 'bounded' }),
    ...(typeof value.returned_count === 'number' ? { returned_count: value.returned_count - missing } : {}) }
  const clean = (part: Row, missing: number): Row => {
    if (!missing) return part
    const meta = row(part.read_adapter_meta), scope = row(meta.document_scope)
    return { ...part, ...(part.complete === true ? { complete: false } : {}), ...(part.coverage === undefined ? {} : { coverage: coverage(part.coverage, missing) }),
      ...(isRow(part.provenance) ? { provenance: { ...part.provenance, source_refs: refs(part.provenance.source_refs) } } : {}),
      ...(isRow(part.read_adapter_meta) ? { read_adapter_meta: { ...meta, ...(meta.coverage === undefined ? {} : { coverage: coverage(meta.coverage, missing) }),
        ...(meta.source_refs === undefined ? {} : { source_refs: refs(meta.source_refs) }),
        limitations: [...Array.isArray(meta.limitations) ? meta.limitations : [], note(missing)],
        ...(Array.isArray(scope.warnings) ? { document_scope: { ...scope, warnings: [...scope.warnings, germanNote(missing)] } } : {}) } } : {}) }
  }
  let at = 0
  const cleaned: Row = { ...clean(page, gone.length), records, ...(parts.length ? { page_metadata: parts.map(part => {
    const from = at
    at += Number(part.record_count)
    const missing = stays.slice(from, at).filter(stay => !stay).length
    return { ...clean(part, missing), record_count: at - from - missing }
  }) } : {}) }
  const whole = result.result !== undefined ? { ...result, result: cleaned } : cleaned
  const text = JSON.stringify(whole), kept = new Set(wording(records))
  if (names(whole) || wording(gone).some(words => !kept.has(words) && text.includes(JSON.stringify(words).slice(1, -1)))) return
  return whole
}
