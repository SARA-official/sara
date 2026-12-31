// Only unchanged host pages can be presented as source results. A program is free
// to return projections, but they must not acquire a host receipt by looking like one.
type Row = Record<string, unknown>
export const object = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v)

export function returnedPages(value: unknown): { label?: string; page: Row }[] | undefined {
  if (object(value) && Array.isArray(value.items)) return [{ page: value }]
  if (!object(value) && !Array.isArray(value)) return
  const entries: { label: string; page: Row }[] = []
  for (const [name, branch] of Object.entries(value)) {
    // A named result can be a page, a Promise.allSettled entry, or the pages of one source in a list.
    // All of them still require an exact, one-to-one match against host-issued pages.
    const settled = object(branch) && !Array.isArray(branch.items) && branch.status === 'fulfilled' && Object.keys(branch).length === 2
      ? branch.value : branch
    const pages = Array.isArray(settled) ? settled : [settled]
    // An empty list has no page that could be shown, so the program is not presented as host reads.
    if (!pages.length) return
    for (const [index, page] of pages.entries()) {
      if (!object(page) || !Array.isArray(page.items) && !(settled !== branch && settled === page)) return
      entries.push({ label: Array.isArray(settled) ? name + ', page ' + (index + 1) : name, page })
    }
  }
  // The label binds a page to its call, so it has to be unique.
  return new Set(entries.map(entry => entry.label)).size === entries.length ? entries : undefined
}

// Compare the same JSON representation that crosses the sandbox boundary. The
// order of completed promises is independent of the order of the returned fields.
export function matchReturnedPages<T extends { call: number }>(result: unknown, reads: readonly T[], issued: WeakMap<T, unknown>,
  knowledgeRefs?: ReadonlyMap<number, readonly (string | null)[]>) {
  const pages = returnedPages(result)
  if (!pages?.length || pages.length !== reads.length) return
  const byPage = new Map<string, number[]>()
  for (const read of reads) {
    if (!issued.has(read)) return
    const key = JSON.stringify(issued.get(read))
    const calls = byPage.get(key) ?? []
    // Two address-free pages can be byte-identical despite different originals.
    // In that case recover in host order instead of guessing the guest's permutation.
    if (calls.length && JSON.stringify(knowledgeRefs?.get(calls[0]!)) !==
        JSON.stringify(knowledgeRefs?.get(read.call))) return
    calls.push(read.call)
    byPage.set(key, calls)
  }
  const matches = []
  for (const { label = null, page } of pages) {
    const call = byPage.get(JSON.stringify(page))?.shift()
    if (call === undefined) return
    matches.push({ label, call })
  }
  return matches
}
