import type { ContactWikiCollectionPage, ObjectWikiPage } from '@sara/contracts'
import { presentContactWiki } from './ContactWikiPresentation'

export class ContactWikiCursorError extends Error {}

export function pageContactWikiCollection(input: {
  page: ObjectWikiPage
  collection: ContactWikiCollectionPage['collection']
  cursor?: string
  limit: 25 | 50 | 100
}): ContactWikiCollectionPage {
  const { page, collection, limit } = input
  const revision = page.projection?.projection_id ?? page.generation.fingerprint ?? 'unprojected'
  let offset = 0
  if (input.cursor) {
    if (input.cursor.length > 512) throw new ContactWikiCursorError('invalid_cursor')
    try {
      const cursor = JSON.parse(Buffer.from(input.cursor, 'base64url').toString('utf8')) as Record<
        string,
        unknown
      >
      if (
        cursor.v !== 1 ||
        cursor.revision !== revision ||
        cursor.collection !== collection ||
        !Number.isSafeInteger(cursor.offset) ||
        typeof cursor.offset !== 'number' ||
        cursor.offset < 0
      ) {
        throw new ContactWikiCursorError('invalid_cursor')
      }
      offset = cursor.offset
    } catch {
      throw new ContactWikiCursorError('invalid_cursor')
    }
  }
  const presentation = presentContactWiki(page)
  const entries =
    collection === 'sources'
      ? presentation.source_register.entries
      : collection === 'raw_units'
        ? presentation.raw_units.unit_ids
        : page.coverage.omitted
  if (offset > entries.length) throw new ContactWikiCursorError('invalid_cursor')
  const hasMore = offset + limit < entries.length
  return {
    collection,
    projection_id: page.projection?.projection_id ?? null,
    count: collection === 'omissions' ? presentation.omissions.count : entries.length,
    entries: entries.slice(offset, offset + limit),
    page_info: {
      page_size: limit,
      has_more: hasMore,
      next_cursor: hasMore
        ? Buffer.from(
            JSON.stringify({ v: 1, revision, collection, offset: offset + limit })
          ).toString('base64url')
        : null,
    },
    complete: collection !== 'omissions' || !presentation.omissions.ids_truncated,
    limitation:
      collection === 'omissions' && presentation.omissions.ids_truncated
        ? 'omission_ids_truncated'
        : null,
  }
}
