/**
 * Pure helpers that shape the UID set of an IMAP import into bounded UID FETCH commands.
 *
 * Why: the import used to hand the whole remaining UID list to one UID FETCH. imapflow joins a
 * number array with commas, so a folder with tens of thousands of UIDs produced a command line of
 * hundreds of KB (servers commonly reject more than 64 KiB), and `max_results` only limited what
 * was stored, not what the server streamed. The caller now caps the list to the number of
 * messages it may still emit and fetches it in batches of at most IMAP_FETCH_BATCH_SIZE UIDs.
 *
 * Order is preserved exactly as given (the import already walks UIDs in ascending search order);
 * nothing here sorts, so the lowest UIDs are taken first when the caller passes them ascending.
 */

export const IMAP_FETCH_BATCH_SIZE = 500

export interface ImapFetchBatch {
  /** UIDs in this batch, in the given order. */
  uids: number[]
  /** IMAP sequence-set string for `UID FETCH`, e.g. "5:9,12,20:21". Accepted by imapflow as a range. */
  set: string
}

/** Keep the first `maxResults` UIDs; a missing or non-positive limit means "no cap". */
export function capImapUidList(uids: readonly number[], maxResults?: number | null): number[] {
  if (maxResults == null || !Number.isFinite(maxResults) || maxResults <= 0) return [...uids]
  return uids.slice(0, Math.floor(maxResults))
}

/**
 * Compress UIDs into an IMAP sequence set. Only runs of strictly consecutive ascending UIDs
 * (each exactly previous + 1) become "a:b"; gaps are never spanned, so the set names exactly the
 * given UIDs.
 */
export function compressImapUidSet(uids: readonly number[]): string {
  const parts: string[] = []
  let start: number | null = null
  let prev = 0
  const flush = () => {
    if (start === null) return
    parts.push(start === prev ? String(start) : `${start}:${prev}`)
  }
  for (const uid of uids) {
    if (start !== null && uid === prev + 1) {
      prev = uid
      continue
    }
    flush()
    start = uid
    prev = uid
  }
  flush()
  return parts.join(',')
}

/** Cap the list to `maxResults`, then split it into batches of at most `batchSize` UIDs. */
export function planImapFetchBatches(
  uids: readonly number[],
  options: { maxResults?: number | null; batchSize?: number } = {}
): ImapFetchBatch[] {
  const requested = options.batchSize
  const batchSize =
    requested != null && Number.isFinite(requested) && requested >= 1
      ? Math.floor(requested)
      : IMAP_FETCH_BATCH_SIZE
  const capped = capImapUidList(uids, options.maxResults)
  const batches: ImapFetchBatch[] = []
  for (let offset = 0; offset < capped.length; offset += batchSize) {
    const slice = capped.slice(offset, offset + batchSize)
    batches.push({ uids: slice, set: compressImapUidSet(slice) })
  }
  return batches
}
